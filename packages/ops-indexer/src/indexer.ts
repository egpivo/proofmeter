import { DatabaseSync } from "node:sqlite";
import {
  atomic,
  blockRanges,
  type NetworkConfig,
  policyVaultAbi,
  serviceRegistryAbi,
  withRetry,
} from "@proofmeter/shared";
import {
  type AbiEvent,
  type Address,
  BaseError,
  BlockNotFoundError,
  erc20Abi,
  getAbiItem,
  type Hex,
  HttpRequestError,
  isAddressEqual,
  type Log,
  type PublicClient,
  parseEventLogs,
  TimeoutError,
} from "viem";

export const VAULT_EVENTS = [
  "Receipt",
  "SessionCreated",
  "SessionKeyRevoked",
  "OwnerCapSet",
  "VelocitySet",
] as const;
export const REGISTRY_EVENTS = ["ServiceRegistered", "ServiceUpdated", "ServiceDeactivated"] as const;

export interface IndexedEvent {
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  blockTimestamp: number;
  contract: "vault" | "registry";
  name: string;
  args: Record<string, unknown>;
}

export interface IndexedReceipt {
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  owner: Address;
  session: Address;
  serviceId: Hex;
  requestId: Hex;
  payee: Address;
  amountRaw: bigint;
  serviceVersion: number;
  appliedTier: number;
  sessionGeneration: bigint;
  timestamp: number;
  /** A token Transfer(vault -> payee, amount) exists in the same transaction. */
  transferMatched: boolean;
}

const ser = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const de = (s: string) =>
  JSON.parse(s, (_k, x) => (typeof x === "string" && /^-?[0-9]+n$/.test(x) ? BigInt(x.slice(0, -1)) : x));

/**
 * Chunked, checkpointed, idempotent indexer for ProofMeter events. Aevum limits eth_getLogs to 1,000
 * blocks, so ranges are split; the checkpoint only advances after a chunk is fully stored, and
 * (txHash, logIndex) is the primary key so re-runs never duplicate records.
 */
export interface EventIndexerOptions {
  chunkSize?: bigint;
  /** Blocks behind head to stay. Legacy default 0; with `reorgRewind` the default is 12 and the minimum 6. */
  confirmations?: bigint;
  retries?: number;
  /** SQLite journal mode. Default "wal" (unchanged). "delete" = rollback journal, required for read-only readers. */
  journalMode?: "wal" | "delete";
  /**
   * Remote-receipts mode. Default false keeps the original behaviour (halt + mark stale on any reorg).
   * When true, a reorg whose common ancestor lies inside the retained `reorgWindow` hash window is repaired
   * by atomically deleting every row above the ancestor and rewinding the checkpoint; a deeper reorg still
   * marks the index stale (fail closed).
   */
  reorgRewind?: boolean;
  /** Number of most recent indexed blocks whose hashes are retained. Default 256. */
  reorgWindow?: number;
  /** Test hooks (crash / race injection). Never set in production. */
  hooks?: {
    beforeCommit?: (chunkEnd: bigint) => void;
    afterCommit?: (chunkEnd: bigint) => void | Promise<void>;
    /** Called after a chunk's logs are fetched, before its consistency checks. */
    afterLogs?: (chunkEnd: bigint) => Promise<void> | void;
    /** Called inside the reorg-rewind transaction, before COMMIT. */
    beforeRewindCommit?: (ancestor: number) => void;
  };
}

/** Schema version of the remote-receipts extensions (generation_totals, registry index, block_hashes). */
export const REMOTE_SCHEMA_VERSION = "2";

export type RpcFailureKind = "missing_block" | "timeout" | "rate_limited" | "unavailable" | "unexpected";

/**
 * A canonical-hash lookup failed for a reason that is NOT evidence of a reorg. The index is left exactly
 * as it was (no invalid_reason, no rows touched); the caller retries on its next sync.
 */
export class TransientRpcError extends Error {
  constructor(
    readonly kind: Exclude<RpcFailureKind, "missing_block">,
    readonly context: string,
    options?: { cause?: unknown },
  ) {
    super(`transient RPC failure (${kind}) during ${context}; index unchanged, retry later`, options);
    this.name = "TransientRpcError";
  }
}

/** The chain changed while a chunk was being read; nothing from that chunk is committed. */
export class ReorgDuringSyncError extends Error {
  constructor(detail: string) {
    super(`chain reorganised while reading a chunk (${detail}); chunk discarded, retry later`);
    this.name = "ReorgDuringSyncError";
  }
}

/**
 * Classifies an RPC failure. Only a node that answered and said the block does not exist (viem
 * BlockNotFoundError, i.e. a null block) counts as "missing_block". Timeouts, HTTP 429, connection or
 * 5xx failures and anything unrecognised are never interpreted as chain evidence.
 */
export function classifyRpcError(e: unknown): RpcFailureKind {
  const chain: unknown[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 10; i++) {
    chain.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  if (chain.some((x) => x instanceof BlockNotFoundError)) return "missing_block";
  if (chain.some((x) => x instanceof TimeoutError || (x instanceof Error && x.name === "TimeoutError")))
    return "timeout";
  const http = chain.find((x) => x instanceof HttpRequestError) as HttpRequestError | undefined;
  if (http?.status === 429 || chain.some((x) => (x as { code?: unknown })?.code === 429))
    return "rate_limited";
  if (http) return "unavailable"; // 5xx, connection refused, fetch failed (no status)
  if (
    chain.some(
      (x) =>
        x instanceof Error &&
        /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up/i.test(x.message),
    )
  )
    return "unavailable";
  if (chain.some((x) => x instanceof BaseError)) return "unexpected";
  return "unexpected";
}

/**
 * Per-call request bound for sync() (hosted runtimes with a hard per-invocation outbound request limit, e.g.
 * Cloudflare Workers Free). The pass stops after the last chunk it can afford and reports `behind`; the
 * checkpoint is committed per chunk as always, so the next call continues exactly where this one stopped.
 * No block is skipped and every canonical-chain / reorg check runs unchanged: only the amount of work per
 * call is bounded. Requests caused by the logs themselves (one receipt look-up per Receipt event, at most one
 * header per log block) are NOT part of the plan; the caller keeps a margin for them.
 */
export interface SyncLimit {
  /** Planned RPC requests for this call: SYNC_FIXED_REQUESTS + per chunk CHUNK_FIXED_REQUESTS + hash-window headers. */
  maxRequests: number;
}
/** Head number + checkpoint canonicality check. */
export const SYNC_FIXED_REQUESTS = 2;
/** Chunk end (before/after/linkage), two getLogs, previous-checkpoint canonicality check. */
export const CHUNK_FIXED_REQUESTS = 6;
/** Smallest useful limit: one chunk of one block. */
export const SYNC_MIN_REQUESTS = SYNC_FIXED_REQUESTS + CHUNK_FIXED_REQUESTS;

export const REORG_MIN_CONFIRMATIONS = 6n;
export const REORG_DEFAULT_CONFIRMATIONS = 12n;
export const REORG_DEFAULT_WINDOW = 256;

export class EventIndexer {
  readonly db: DatabaseSync;
  private readonly vaultEvents: AbiEvent[];
  private readonly registryEvents: AbiEvent[];

  constructor(
    private readonly cfg: NetworkConfig,
    private readonly client: PublicClient,
    dbPath: string,
    private readonly opts: EventIndexerOptions = {},
  ) {
    if (opts.reorgRewind) {
      const c = opts.confirmations ?? REORG_DEFAULT_CONFIRMATIONS;
      if (c < REORG_MIN_CONFIRMATIONS)
        throw new Error(`reorgRewind requires confirmations >= ${REORG_MIN_CONFIRMATIONS} (got ${c})`);
      const w = opts.reorgWindow ?? REORG_DEFAULT_WINDOW;
      if (!Number.isInteger(w) || w < 1) throw new Error("reorgWindow must be a positive integer");
    }
    const journal = opts.journalMode ?? "wal";
    if (journal !== "wal" && journal !== "delete") throw new Error(`unknown journalMode ${String(journal)}`);
    this.db = new DatabaseSync(dbPath);
    const mode = (
      this.db.prepare(`PRAGMA journal_mode=${journal === "wal" ? "WAL" : "DELETE"}`).get() as {
        journal_mode: string;
      }
    ).journal_mode;
    if (mode.toLowerCase() !== journal)
      throw new Error(`could not set journal_mode=${journal} (got ${mode})`);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS events (
        tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL,
        block_timestamp INTEGER NOT NULL, contract TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL,
        PRIMARY KEY (tx_hash, log_index));
      CREATE INDEX IF NOT EXISTS events_name ON events(name, block_number);
      CREATE TABLE IF NOT EXISTS receipts (
        tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, owner TEXT NOT NULL,
        session TEXT NOT NULL, service_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, payee TEXT NOT NULL,
        amount_raw TEXT NOT NULL, service_version INTEGER NOT NULL, applied_tier INTEGER NOT NULL,
        session_generation TEXT NOT NULL, timestamp INTEGER NOT NULL, transfer_matched INTEGER NOT NULL,
        PRIMARY KEY (tx_hash, log_index));
      CREATE TABLE IF NOT EXISTS checkpoint (id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, vault TEXT NOT NULL,
        last_block INTEGER NOT NULL);`);
    // B4: canonicality columns, added in place to existing databases (both nullable).
    const cols = (this.db.prepare("PRAGMA table_info(checkpoint)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    if (!cols.includes("last_block_hash"))
      this.db.exec("ALTER TABLE checkpoint ADD COLUMN last_block_hash TEXT");
    if (!cols.includes("invalid_reason"))
      this.db.exec("ALTER TABLE checkpoint ADD COLUMN invalid_reason TEXT");
    if (opts.reorgRewind) this.migrateRemoteSchema();
    this.vaultEvents = VAULT_EVENTS.map((n) => getAbiItem({ abi: policyVaultAbi, name: n }) as AbiEvent);
    this.registryEvents = REGISTRY_EVENTS.map(
      (n) => getAbiItem({ abi: serviceRegistryAbi, name: n }) as AbiEvent,
    );
  }

  /**
   * Remote-receipts schema (reorgRewind mode only; legacy databases keep exactly the 998c849 schema):
   *  - receipts_session index (bounded per-session pages) and block_hashes (reorg window);
   *  - generation_totals(session, generation) -> exact decimal uint256 sum and count, maintained in the
   *    same transaction as every receipt insert and every reorg deletion;
   *  - events_registry index for the bounded ServiceRegistered query;
   *  - index_meta.remote_schema marker. A reader refuses an index without the current marker, so a
   *    database whose totals were never built (or are being rebuilt) is never reported as complete.
   * Migration of an existing index: one IMMEDIATE transaction rebuilds the totals by streaming receipts
   * (iterate(), not all()) and then sets the marker. Rollback to older code is harmless: the extra table,
   * index and marker are ignored by it.
   */
  private migrateRemoteSchema(): void {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS receipts_session ON receipts(session, block_number, log_index);
      CREATE TABLE IF NOT EXISTS block_hashes (block INTEGER PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS generation_totals (
        session TEXT NOT NULL, generation TEXT NOT NULL, total_raw TEXT NOT NULL, receipt_count INTEGER NOT NULL,
        PRIMARY KEY (session, generation));
      CREATE INDEX IF NOT EXISTS events_registry ON events(contract, name, block_number, log_index);`);
    const v = this.db.prepare("SELECT value FROM index_meta WHERE key='remote_schema'").get() as
      | { value: string }
      | undefined;
    if (v?.value === REMOTE_SCHEMA_VERSION) return;
    atomic(
      this.db,
      () => {
        this.db.exec("DELETE FROM generation_totals");
        const acc = new Map<string, { s: string; g: string; t: bigint; n: number }>();
        const it = this.db
          .prepare("SELECT session, session_generation g, amount_raw a FROM receipts")
          .iterate() as Iterable<{ session: string; g: string; a: string }>;
        for (const r of it) {
          const key = `${r.session.toLowerCase()}|${r.g}`;
          const cur = acc.get(key) ?? { s: r.session.toLowerCase(), g: r.g, t: 0n, n: 0 };
          cur.t += BigInt(r.a);
          cur.n += 1;
          acc.set(key, cur);
        }
        const ins = this.db.prepare(
          "INSERT INTO generation_totals (session, generation, total_raw, receipt_count) VALUES (?, ?, ?, ?)",
        );
        for (const x of acc.values()) ins.run(x.s, x.g, x.t.toString(), x.n);
        this.db
          .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('remote_schema', ?)")
          .run(REMOTE_SCHEMA_VERSION);
      },
      "immediate",
    );
  }

  /** Adds (sign 1) or removes (sign -1) one receipt amount from its generation total. Exact BigInt. */
  private adjustTotal(session: string, generation: string, amountRaw: string, sign: 1 | -1): void {
    const s = session.toLowerCase();
    const row = this.db
      .prepare("SELECT total_raw, receipt_count FROM generation_totals WHERE session = ? AND generation = ?")
      .get(s, generation) as { total_raw: string; receipt_count: number } | undefined;
    const total = BigInt(row?.total_raw ?? "0") + BigInt(sign) * BigInt(amountRaw);
    const count = (row?.receipt_count ?? 0) + sign;
    if (total < 0n || count < 0) throw new Error(`generation total underflow for ${s}/${generation}`);
    if (count === 0) {
      this.db
        .prepare("DELETE FROM generation_totals WHERE session = ? AND generation = ?")
        .run(s, generation);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO generation_totals (session, generation, total_raw, receipt_count) VALUES (?, ?, ?, ?)
         ON CONFLICT(session, generation) DO UPDATE SET total_raw = excluded.total_raw,
           receipt_count = excluded.receipt_count`,
      )
      .run(s, generation, total.toString(), count);
  }

  checkpoint(): bigint | undefined {
    const r = this.db.prepare("SELECT chain_id, vault, last_block FROM checkpoint WHERE id='main'").get() as
      | { chain_id: number; vault: string; last_block: number }
      | undefined;
    if (!r) return undefined;
    if (r.chain_id !== this.cfg.chainId || !isAddressEqual(r.vault as Address, this.cfg.vault))
      throw new Error("indexer database belongs to a different chain or vault");
    return BigInt(r.last_block);
  }

  /**
   * Canonicality of the index. `stale` means the checkpoint block is no longer on the canonical chain
   * (a reorganisation): the index stops advancing and keeps every row as it was. Nothing is discarded
   * or rebuilt automatically; the operator rebuilds by stopping the indexer, moving the INDEXER_DB
   * file aside and restarting (it re-indexes from the deployment block).
   */
  status(): { status: "ok" | "stale"; reason: string | null; checkpointBlock: bigint | null } {
    const r = this.db.prepare("SELECT last_block, invalid_reason FROM checkpoint WHERE id='main'").get() as
      | { last_block: number; invalid_reason: string | null }
      | undefined;
    return {
      status: r?.invalid_reason ? "stale" : "ok",
      reason: r?.invalid_reason ?? null,
      checkpointBlock: r ? BigInt(r.last_block) : null,
    };
  }

  /**
   * Indexes from the checkpoint (or deployment block) to head - confirmations. Returns blocks covered.
   * With a `limit` the pass is bounded (see SyncLimit): `to` is the last block committed by this call,
   * `target` the block it was heading for and `behind` whether another call is needed to reach it.
   */
  async sync(
    limit?: SyncLimit,
  ): Promise<{ from: bigint; to: bigint; events: number; target?: bigint; behind?: boolean } | undefined> {
    if (limit && !(Number.isInteger(limit.maxRequests) && limit.maxRequests >= SYNC_MIN_REQUESTS))
      throw new Error(`sync limit must be an integer >= ${SYNC_MIN_REQUESTS} requests`);
    const st = this.status();
    if (st.status === "stale")
      throw new Error(`indexer is stale (${st.reason}); rebuild it from a fresh INDEXER_DB`);
    const head = await withRetry(() => this.client.getBlockNumber({ cacheTime: 0 }), this.opts.retries ?? 3);
    const to = head - (this.opts.confirmations ?? (this.opts.reorgRewind ? REORG_DEFAULT_CONFIRMATIONS : 0n));
    let cp = this.checkpoint();
    // bounded pass: what the ancestor search may spend (the checkpoint check itself is in SYNC_FIXED_REQUESTS)
    let planned = limit ? limit.maxRequests - SYNC_FIXED_REQUESTS : 0;
    if (cp !== undefined && this.opts.reorgRewind) {
      const r = await this.repairReorg(cp, limit ? planned : undefined);
      if (r.searching) {
        // the common ancestor is not found yet; the search continues from its saved cursor next call
        return { from: cp + 1n, to: cp, events: 0, target: to, behind: true };
      }
      cp = r.cp;
      planned -= r.used;
    } else if (cp !== undefined) {
      const stored = (
        this.db.prepare("SELECT last_block_hash FROM checkpoint WHERE id='main'").get() as {
          last_block_hash: string | null;
        }
      ).last_block_hash;
      // databases written before the hash column existed cannot be checked until their next chunk
      if (stored) {
        const now = await withRetry(() => this.client.getBlock({ blockNumber: cp }), this.opts.retries ?? 3);
        if (now.hash?.toLowerCase() !== stored.toLowerCase()) {
          const reason = `reorg_detected_at_block_${cp}`;
          this.db.prepare("UPDATE checkpoint SET invalid_reason = ? WHERE id='main'").run(reason);
          throw new Error(`indexer checkpoint block ${cp} is not canonical (${reason}); index marked stale`);
        }
      }
    }
    const from = cp === undefined ? this.cfg.deploymentBlock : cp + 1n;
    if (from > to) return undefined;
    let count = 0;
    // bounded pass: headers are only fetched for blocks inside the hash window of the sync target (store())
    const windowStart = to - BigInt(this.opts.reorgWindow ?? REORG_DEFAULT_WINDOW) + 1n;
    let done = from - 1n;
    for (const range of limit ? [] : blockRanges(from, to, this.opts.chunkSize ?? 1000n)) {
      count += await this.syncChunk(range[0], range[1], to);
      done = range[1];
    }
    while (limit && done < to) {
      const a = done + 1n;
      const chunk = this.opts.chunkSize ?? 1000n;
      let b = a + chunk - 1n < to ? a + chunk - 1n : to;
      const afford = planned - CHUNK_FIXED_REQUESTS;
      if (afford < 0) break;
      const firstHeader = a > windowStart ? a : windowStart; // blocks [firstHeader, b-1] need one header each
      if (b - firstHeader > BigInt(afford)) b = firstHeader + BigInt(afford);
      planned -= CHUNK_FIXED_REQUESTS + (b > firstHeader ? Number(b - firstHeader) : 0);
      count += await this.syncChunk(a, b, to);
      done = b;
    }
    if (limit) return { from, to: done, events: count, target: to, behind: done < to };
    return { from, to, events: count };
  }

  /** One chunk [a, b] of a sync heading for block `to`: fetch, check canonicality, store, checkpoint. */
  private async syncChunk(a: bigint, b: bigint, to: bigint): Promise<number> {
    let count = 0;
    {
      // reorgRewind: read the chunk-end hash BEFORE the logs and again AFTER; a reorg in between
      // changes it (hashes chain), so the chunk is discarded instead of committed under a canonical hash
      const endBefore = this.opts.reorgRewind
        ? await this.blockOrTransient(b, "chunk end (before logs)")
        : undefined;
      const [vLogs, rLogs] = await Promise.all([
        withRetry(
          () =>
            this.client.getLogs({
              address: this.cfg.vault,
              events: this.vaultEvents,
              fromBlock: a,
              toBlock: b,
            }),
          this.opts.retries ?? 3,
        ),
        withRetry(
          () =>
            this.client.getLogs({
              address: this.cfg.registry,
              events: this.registryEvents,
              fromBlock: a,
              toBlock: b,
            }),
          this.opts.retries ?? 3,
        ),
      ]);
      if (this.opts.reorgRewind) {
        await this.opts.hooks?.afterLogs?.(b);
        // Inter-chunk boundary: the checkpoint committed by the PREVIOUS chunk (or a previous sync) must
        // still be canonical. Checked between the two chunk-end reads: if both end reads agree, no reorg
        // at or below block b happened in between, so the committed checkpoint and this chunk are on one
        // chain. Without this, a reorg after chunk N's COMMIT could leave chunk N's orphaned rows under a
        // canonical checkpoint written by chunk N+1, undetectable by later syncs.
        const prev = this.db
          .prepare("SELECT last_block, last_block_hash FROM checkpoint WHERE id='main'")
          .get() as { last_block: number; last_block_hash: string | null } | undefined;
        if (prev) {
          const canon = await this.canonicalHash(BigInt(prev.last_block));
          if (!prev.last_block_hash || canon !== prev.last_block_hash.toLowerCase())
            throw new ReorgDuringSyncError(
              `previously committed checkpoint ${prev.last_block} is no longer canonical; next sync repairs it`,
            );
        }
        const endAfter = await this.blockOrTransient(b, "chunk end (after logs)");
        if (!endBefore?.hash || endAfter.hash?.toLowerCase() !== endBefore.hash.toLowerCase())
          throw new ReorgDuringSyncError(`block ${b} hash changed while its logs were read`);
        count += await this.store(vLogs as Log[], rLogs as Log[], a, b, endAfter.hash as Hex, to);
        return count;
      }
      const end = await withRetry(() => this.client.getBlock({ blockNumber: b }), this.opts.retries ?? 3);
      count += await this.store(vLogs as Log[], rLogs as Log[], a, b, end.hash as Hex, to);
    }
    return count;
  }

  /** getBlock that throws TransientRpcError for anything other than a genuinely missing block. */
  private async blockOrTransient(block: bigint, context: string) {
    try {
      return await withRetry(() => this.client.getBlock({ blockNumber: block }), this.opts.retries ?? 3);
    } catch (e) {
      const kind = classifyRpcError(e);
      if (kind === "missing_block") throw new ReorgDuringSyncError(`block ${block} disappeared (${context})`);
      throw new TransientRpcError(kind, `${context} at block ${block}`, { cause: e });
    }
  }

  /**
   * Canonical hash of `block`, or null ONLY when the node answered that the block does not exist (the
   * canonical chain is now shorter). Timeouts, 429, connection failures and unexpected responses throw
   * TransientRpcError and are never treated as reorg evidence.
   */
  private async canonicalHash(block: bigint): Promise<string | null> {
    try {
      const b = await withRetry(() => this.client.getBlock({ blockNumber: block }), this.opts.retries ?? 3);
      return b.hash ? b.hash.toLowerCase() : null;
    } catch (e) {
      const kind = classifyRpcError(e);
      if (kind === "missing_block") return null;
      throw new TransientRpcError(kind, `canonical hash of block ${block}`, { cause: e });
    }
  }

  /**
   * Reorg repair (reorgRewind mode). Block hashes chain, so a reorg at any depth below the checkpoint
   * changes the checkpoint's own hash: comparing it detects every reorg. The common ancestor is then the
   * highest retained block whose stored hash is still canonical. Everything above it is deleted and the
   * checkpoint rewound in ONE transaction. No retained match (deeper than the window) -> stale, throw.
   * Returns the (possibly rewound) checkpoint.
   */
  private async repairReorg(
    cp: bigint,
    /** Bounded pass: ancestor-candidate look-ups this call may make (one request each). */
    allowance?: number,
  ): Promise<{ cp: bigint; used: number; searching?: true }> {
    const stored = (
      this.db.prepare("SELECT last_block_hash FROM checkpoint WHERE id='main'").get() as {
        last_block_hash: string | null;
      }
    ).last_block_hash;
    if (!stored) {
      const reason = "checkpoint_without_hash";
      this.db.prepare("UPDATE checkpoint SET invalid_reason = ? WHERE id='main'").run(reason);
      throw new Error(`indexer checkpoint ${cp} has no stored hash (${reason}); index marked stale`);
    }
    if ((await this.canonicalHash(cp)) === stored.toLowerCase()) {
      this.clearReorgSearch();
      return { cp, used: 0 };
    }
    // Resumable search (bounded passes, restarts): retained blocks at or above `below` were already found
    // non-canonical for THIS checkpoint (block and hash). A cursor for any other checkpoint is ignored.
    const key = `${cp}:${stored.toLowerCase()}`;
    const saved = this.db.prepare("SELECT value FROM index_meta WHERE key='reorg_search'").get() as
      | { value: string }
      | undefined;
    const cur = saved ? (JSON.parse(saved.value) as { key: string; below: number }) : undefined;
    const below = cur && cur.key === key ? cur.below : Number(cp);
    const retained = this.db
      .prepare("SELECT block, hash FROM block_hashes WHERE block < ? ORDER BY block DESC")
      .all(below) as Array<{ block: number; hash: string }>;
    let used = 0;
    for (const r of retained) {
      if (allowance !== undefined && used >= allowance) return { cp, used, searching: true };
      used++;
      if ((await this.canonicalHash(BigInt(r.block))) !== r.hash) {
        // durable progress: a budget stop, an RPC error or a restart resumes below this block
        this.db
          .prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('reorg_search', ?)")
          .run(JSON.stringify({ key, below: r.block }));
        continue;
      }
      const a = r.block;
      atomic(
        this.db,
        () => {
          // reverse the generation totals for every receipt being orphaned, in the same transaction
          const orphaned = this.db
            .prepare(
              "SELECT session, session_generation g, amount_raw a FROM receipts WHERE block_number > ?",
            )
            .iterate(a) as Iterable<{ session: string; g: string; a: string }>;
          for (const o of [...orphaned]) this.adjustTotal(o.session, o.g, o.a, -1);
          this.db.prepare("DELETE FROM receipts WHERE block_number > ?").run(a);
          this.db.prepare("DELETE FROM events WHERE block_number > ?").run(a);
          this.db.prepare("DELETE FROM block_hashes WHERE block > ?").run(a);
          this.db
            .prepare(
              "UPDATE checkpoint SET last_block = ?, last_block_hash = ?, invalid_reason = NULL WHERE id='main'",
            )
            .run(a, r.hash);
          this.db.prepare("DELETE FROM index_meta WHERE key='reorg_search'").run();
          this.opts.hooks?.beforeRewindCommit?.(a);
        },
        "immediate",
      );
      return { cp: BigInt(a), used };
    }
    const reason = `reorg_deeper_than_window_at_block_${cp}`;
    this.clearReorgSearch();
    this.db.prepare("UPDATE checkpoint SET invalid_reason = ? WHERE id='main'").run(reason);
    throw new Error(`indexer checkpoint block ${cp} is not canonical (${reason}); index marked stale`);
  }

  private clearReorgSearch() {
    this.db.prepare("DELETE FROM index_meta WHERE key='reorg_search'").run();
  }

  private async store(
    vLogs: Log[],
    rLogs: Log[],
    chunkStart: bigint,
    chunkEnd: bigint,
    chunkEndHash: Hex,
    syncTarget: bigint,
  ): Promise<number> {
    const timestamps = new Map<bigint, number>();
    const hashes = new Map<bigint, string>();
    const parents = new Map<bigint, string>();
    if (this.opts.reorgRewind) {
      // retain one hash per block for the last `reorgWindow` blocks of this chunk, so any reorg whose fork
      // point lies inside the window finds a stored common ancestor
      // only blocks that can still be inside the window once this sync finishes (bounded backfill cost)
      const w = BigInt(this.opts.reorgWindow ?? REORG_DEFAULT_WINDOW);
      let startAt = syncTarget - w + 1n;
      if (startAt < chunkStart) startAt = chunkStart;
      if (startAt < 0n) startAt = 0n;
      for (let bn = chunkEnd - 1n; bn >= startAt; bn--) {
        const known = this.db.prepare("SELECT 1 FROM block_hashes WHERE block = ?").get(Number(bn));
        if (known) continue;
        const blk = await this.blockOrTransient(bn, "hash window");
        if (blk.hash) hashes.set(bn, blk.hash.toLowerCase());
        if (blk.parentHash) parents.set(bn, blk.parentHash.toLowerCase());
        timestamps.set(bn, Number(blk.timestamp));
      }
      hashes.set(chunkEnd, chunkEndHash.toLowerCase());
      // every retained hash in this chunk must form one parent-linked chain ending at the chunk end
      const endBlock = await this.blockOrTransient(chunkEnd, "chunk end linkage");
      if (endBlock.hash?.toLowerCase() !== chunkEndHash.toLowerCase())
        throw new ReorgDuringSyncError(`block ${chunkEnd} hash changed during the window read`);
      if (endBlock.parentHash) parents.set(chunkEnd, endBlock.parentHash.toLowerCase());
      for (const [bn, h] of hashes) {
        const child = parents.get(bn + 1n);
        if (child !== undefined && hashes.has(bn + 1n) && child !== h)
          throw new ReorgDuringSyncError(`hash window is not parent-linked at block ${bn}`);
      }
    }
    const ts = async (bn: bigint) => {
      let t = timestamps.get(bn);
      if (t === undefined) {
        t = Number((await withRetry(() => this.client.getBlock({ blockNumber: bn }))).timestamp);
        timestamps.set(bn, t);
      }
      return t;
    };
    const decoded = [
      ...parseEventLogs({ abi: policyVaultAbi, logs: vLogs }).map((l) => ({ l, contract: "vault" as const })),
      ...parseEventLogs({ abi: serviceRegistryAbi, logs: rLogs }).map((l) => ({
        l,
        contract: "registry" as const,
      })),
    ];
    const rows: IndexedEvent[] = [];
    const receipts: IndexedReceipt[] = [];
    for (const { l, contract } of decoded) {
      if (l.blockNumber === null || l.transactionHash === null || l.logIndex === null) continue;
      if (this.opts.reorgRewind) {
        // a log must come from the same chain as the hashes we are about to retain
        let h = hashes.get(l.blockNumber);
        if (h === undefined) {
          const blk = await this.blockOrTransient(l.blockNumber, "log block");
          h = blk.hash?.toLowerCase() ?? "";
          timestamps.set(l.blockNumber, Number(blk.timestamp));
        }
        if (!l.blockHash || l.blockHash.toLowerCase() !== h)
          throw new ReorgDuringSyncError(
            `log ${l.transactionHash}:${l.logIndex} is not on the canonical block ${l.blockNumber}`,
          );
      }
      const args = l.args as Record<string, unknown>;
      rows.push({
        txHash: l.transactionHash,
        logIndex: l.logIndex,
        blockNumber: l.blockNumber,
        blockTimestamp: await ts(l.blockNumber),
        contract,
        name: l.eventName,
        args,
      });
      if (contract === "vault" && l.eventName === "Receipt") {
        const a = l.args;
        const txr = await withRetry(() =>
          this.client.getTransactionReceipt({ hash: l.transactionHash as Hex }),
        );
        const matched = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: txr.logs }).some(
          (t) =>
            isAddressEqual(t.address, this.cfg.token) &&
            isAddressEqual(t.args.from, this.cfg.vault) &&
            isAddressEqual(t.args.to, a.payee) &&
            t.args.value === a.amount,
        );
        receipts.push({
          txHash: l.transactionHash,
          logIndex: l.logIndex,
          blockNumber: l.blockNumber,
          owner: a.owner,
          session: a.session,
          serviceId: a.serviceId,
          requestId: a.requestId,
          payee: a.payee,
          amountRaw: a.amount,
          serviceVersion: Number(a.serviceVersion),
          appliedTier: Number(a.appliedTier),
          sessionGeneration: a.sessionGeneration,
          timestamp: Number(a.timestamp),
          transferMatched: matched,
        });
      }
    }
    const insEv = this.db.prepare(
      `INSERT OR IGNORE INTO events (tx_hash, log_index, block_number, block_timestamp, contract, name, args)
       VALUES (?,?,?,?,?,?,?)`,
    );
    const insR = this.db.prepare(
      `INSERT OR IGNORE INTO receipts (tx_hash, log_index, block_number, owner, session, service_id, request_id,
       payee, amount_raw, service_version, applied_tier, session_generation, timestamp, transfer_matched)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    atomic(
      this.db,
      () => {
        for (const r of rows)
          insEv.run(
            r.txHash.toLowerCase(),
            r.logIndex,
            Number(r.blockNumber),
            r.blockTimestamp,
            r.contract,
            r.name,
            ser(r.args),
          );
        for (const r of receipts) {
          const res = insR.run(
            r.txHash.toLowerCase(),
            r.logIndex,
            Number(r.blockNumber),
            r.owner,
            r.session,
            r.serviceId,
            r.requestId.toLowerCase(),
            r.payee,
            r.amountRaw.toString(),
            r.serviceVersion,
            r.appliedTier,
            r.sessionGeneration.toString(),
            r.timestamp,
            r.transferMatched ? 1 : 0,
          );
          // exact uint256 generation totals, same transaction; only for rows actually inserted
          if (this.opts.reorgRewind && Number(res.changes) === 1)
            this.adjustTotal(r.session, r.sessionGeneration.toString(), r.amountRaw.toString(), 1);
        }
        this.db
          .prepare(
            `INSERT INTO checkpoint (id, chain_id, vault, last_block, last_block_hash) VALUES ('main', ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET last_block = excluded.last_block,
             last_block_hash = excluded.last_block_hash`,
          )
          .run(this.cfg.chainId, this.cfg.vault, Number(chunkEnd), chunkEndHash.toLowerCase());
        if (this.opts.reorgRewind) {
          const insH = this.db.prepare("INSERT OR REPLACE INTO block_hashes (block, hash) VALUES (?, ?)");
          for (const [bn, h] of hashes) insH.run(Number(bn), h);
          const keep = Number(chunkEnd) - (this.opts.reorgWindow ?? REORG_DEFAULT_WINDOW);
          this.db.prepare("DELETE FROM block_hashes WHERE block <= ?").run(keep);
        }
        this.opts.hooks?.beforeCommit?.(chunkEnd);
      },
      "deferred",
    );
    await this.opts.hooks?.afterCommit?.(chunkEnd);
    return rows.length;
  }

  events(name?: string): IndexedEvent[] {
    const rows = (
      name
        ? this.db.prepare("SELECT * FROM events WHERE name = ? ORDER BY block_number, log_index").all(name)
        : this.db.prepare("SELECT * FROM events ORDER BY block_number, log_index").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      txHash: r.tx_hash as Hex,
      logIndex: Number(r.log_index),
      blockNumber: BigInt(r.block_number as number),
      blockTimestamp: Number(r.block_timestamp),
      contract: r.contract as "vault" | "registry",
      name: String(r.name),
      args: de(String(r.args)),
    }));
  }

  receipts(limit = 1000): IndexedReceipt[] {
    const rows = this.db
      .prepare("SELECT * FROM receipts ORDER BY block_number DESC, log_index DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      txHash: r.tx_hash as Hex,
      logIndex: Number(r.log_index),
      blockNumber: BigInt(r.block_number as number),
      owner: r.owner as Address,
      session: r.session as Address,
      serviceId: r.service_id as Hex,
      requestId: r.request_id as Hex,
      payee: r.payee as Address,
      amountRaw: BigInt(String(r.amount_raw)),
      serviceVersion: Number(r.service_version),
      appliedTier: Number(r.applied_tier),
      sessionGeneration: BigInt(String(r.session_generation)),
      timestamp: Number(r.timestamp),
      transferMatched: Number(r.transfer_matched) === 1,
    }));
  }

  close(): void {
    this.db.close();
  }
}
