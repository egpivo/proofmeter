import { DatabaseSync } from "node:sqlite";
import {
  blockRanges,
  type NetworkConfig,
  policyVaultAbi,
  serviceRegistryAbi,
  withRetry,
} from "@proofmeter/shared";
import {
  type AbiEvent,
  type Address,
  erc20Abi,
  getAbiItem,
  type Hex,
  isAddressEqual,
  type Log,
  type PublicClient,
  parseEventLogs,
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
export class EventIndexer {
  readonly db: DatabaseSync;
  private readonly vaultEvents: AbiEvent[];
  private readonly registryEvents: AbiEvent[];

  constructor(
    private readonly cfg: NetworkConfig,
    private readonly client: PublicClient,
    dbPath: string,
    private readonly opts: { chunkSize?: bigint; confirmations?: bigint; retries?: number } = {},
  ) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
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
    this.vaultEvents = VAULT_EVENTS.map((n) => getAbiItem({ abi: policyVaultAbi, name: n }) as AbiEvent);
    this.registryEvents = REGISTRY_EVENTS.map(
      (n) => getAbiItem({ abi: serviceRegistryAbi, name: n }) as AbiEvent,
    );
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

  /** Indexes from the checkpoint (or deployment block) to head - confirmations. Returns blocks covered. */
  async sync(): Promise<{ from: bigint; to: bigint; events: number } | undefined> {
    const st = this.status();
    if (st.status === "stale")
      throw new Error(`indexer is stale (${st.reason}); rebuild it from a fresh INDEXER_DB`);
    const head = await withRetry(() => this.client.getBlockNumber({ cacheTime: 0 }), this.opts.retries ?? 3);
    const to = head - (this.opts.confirmations ?? 0n);
    const cp = this.checkpoint();
    if (cp !== undefined) {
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
    for (const [a, b] of blockRanges(from, to, this.opts.chunkSize ?? 1000n)) {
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
      const end = await withRetry(() => this.client.getBlock({ blockNumber: b }), this.opts.retries ?? 3);
      count += await this.store(vLogs as Log[], rLogs as Log[], b, end.hash as Hex);
    }
    return { from, to, events: count };
  }

  private async store(vLogs: Log[], rLogs: Log[], chunkEnd: bigint, chunkEndHash: Hex): Promise<number> {
    const timestamps = new Map<bigint, number>();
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
    this.db.exec("BEGIN");
    try {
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
      for (const r of receipts)
        insR.run(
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
      this.db
        .prepare(
          `INSERT INTO checkpoint (id, chain_id, vault, last_block, last_block_hash) VALUES ('main', ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET last_block = excluded.last_block,
             last_block_hash = excluded.last_block_hash`,
        )
        .run(this.cfg.chainId, this.cfg.vault, Number(chunkEnd), chunkEndHash.toLowerCase());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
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
