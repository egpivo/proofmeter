import type { DatabaseSync } from "node:sqlite";
import { TRANSACTION_STATES, type TransactionState } from "@proofmeter/shared";

/**
 * Durable payment journal (Issue #13 §2). Lives in the existing per-runtime MCP SQLite database (the
 * same connection as the AuditStore). One row per quote/requestId, plus one `payment_attempts` row per
 * signed transaction for that requestId (a proven revert is retried with the SAME requestId, and the
 * earlier attempt's evidence is never overwritten). It never stores private keys, passwords or signed
 * raw transactions: v1 keeps ambiguous transactions pending for reconciliation instead of rebroadcasting.
 *
 * Unresolved states block any new quote for the session until reconciled:
 *   signed, broadcast_unknown, pending, confirmed, rpc_verified, cross_verified, reverted, retry_ready,
 *   reconciliation_required
 *
 * Session admission (cross-process): `session_leases` holds at most one live lease per session. Every
 * write that can lead to a new payment (inserting a quote, recording a signature) is fenced: it commits
 * only inside the same SQLite transaction that proves this owner still holds an unexpired lease.
 * Coordination therefore requires every process of a session to use the SAME database file; main.ts
 * refuses to start a second database for a session (see session-binding.ts).
 */
export const UNRESOLVED_STATES: readonly TransactionState[] = [
  "signed",
  "broadcast_unknown",
  "pending",
  "confirmed",
  "rpc_verified",
  "cross_verified",
  "reverted",
  "retry_ready",
  "reconciliation_required",
];
const PRE_SIGN_STATES: readonly TransactionState[] = ["quoted", "validated", "simulated"];

export interface JournalRow {
  requestId: string;
  session: string;
  runtime: string;
  resource: string;
  providerUrl: string;
  chainId: number;
  vault: string;
  serviceId: string;
  serviceVersion: number;
  amountRaw: string;
  payee: string;
  state: TransactionState;
  calldataHash: string | null;
  nonce: number | null;
  gas: string | null;
  feePerGas: string | null;
  /** Hash of the CURRENT attempt. Every attempt's hash is kept in `payment_attempts`. */
  txHash: string | null;
  signBlock: string | null;
  reason: string | null;
  /** Number of signed attempts for this requestId (0 before the first signature). */
  attempt: number;
  createdAt: number;
  updatedAt: number;
}

export interface AttemptRow {
  requestId: string;
  attempt: number;
  txHash: string;
  nonce: number;
  calldataHash: string | null;
  signBlock: string | null;
  receiptStatus: string | null;
  receiptBlockNumber: string | null;
  receiptBlockHash: string | null;
  outcome: string | null;
  createdAt: number;
  updatedAt: number;
}

export type NewJournalRow = Pick<
  JournalRow,
  | "requestId"
  | "session"
  | "runtime"
  | "resource"
  | "providerUrl"
  | "chainId"
  | "vault"
  | "serviceId"
  | "serviceVersion"
  | "amountRaw"
  | "payee"
>;

type TransitionFields = Partial<
  Pick<JournalRow, "calldataHash" | "nonce" | "gas" | "feePerGas" | "txHash" | "signBlock" | "reason">
>;

/** Thrown by fenced writes when this owner does not hold the session lease (no write happened). */
export class LeaseLostError extends Error {
  constructor(session: string) {
    super(`payment lease for session ${session} is not held by this process`);
  }
}
/** Thrown by a fenced quote insert when the session already has an unresolved payment. */
export class UnresolvedExistsError extends Error {
  constructor(readonly row: JournalRow) {
    super(`session has an unresolved payment ${row.requestId}`);
  }
}

const now = () => Math.floor(Date.now() / 1000);
const states = TRANSACTION_STATES.map((s) => `'${s}'`).join(",");
const JOURNAL_DDL = (name: string) => `CREATE TABLE ${name} (
        request_id TEXT PRIMARY KEY, session TEXT NOT NULL, runtime TEXT NOT NULL, resource TEXT NOT NULL,
        provider_url TEXT NOT NULL, chain_id INTEGER NOT NULL, vault TEXT NOT NULL, service_id TEXT NOT NULL,
        service_version INTEGER NOT NULL, amount_raw TEXT NOT NULL, payee TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (${states})),
        calldata_hash TEXT, nonce INTEGER, gas TEXT, fee_per_gas TEXT, tx_hash TEXT UNIQUE, sign_block TEXT,
        reason TEXT, attempt INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`;
const OLD_COLUMNS =
  "request_id, session, runtime, resource, provider_url, chain_id, vault, service_id, service_version, amount_raw, payee, state, calldata_hash, nonce, gas, fee_per_gas, tx_hash, sign_block, reason, created_at, updated_at";

export class PaymentJournal {
  private depth = 0;

  constructor(private readonly db: DatabaseSync) {
    db.exec("PRAGMA busy_timeout=5000;");
    this.tx(() => {
      const existing = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_journal'")
        .get() as { sql?: string } | undefined;
      if (!existing) db.exec(`${JOURNAL_DDL("payment_journal")};`);
      else if (!String(existing.sql).includes("'retry_ready'")) {
        // v1 schema (dd864ef): widen the state CHECK and add `attempt`; rows are copied verbatim.
        db.exec(`${JOURNAL_DDL("payment_journal_v2")};
          INSERT INTO payment_journal_v2 (${OLD_COLUMNS}) SELECT ${OLD_COLUMNS} FROM payment_journal;
          UPDATE payment_journal_v2 SET attempt = 1 WHERE tx_hash IS NOT NULL;
          DROP TABLE payment_journal;
          ALTER TABLE payment_journal_v2 RENAME TO payment_journal;`);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS payment_journal_session ON payment_journal(session, state);
        CREATE TABLE IF NOT EXISTS payment_journal_transitions (
          id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
          at INTEGER NOT NULL, note TEXT);
        CREATE TABLE IF NOT EXISTS payment_attempts (
          request_id TEXT NOT NULL, attempt INTEGER NOT NULL, tx_hash TEXT NOT NULL UNIQUE, nonce INTEGER NOT NULL,
          calldata_hash TEXT, sign_block TEXT, receipt_status TEXT, receipt_block_number TEXT,
          receipt_block_hash TEXT, outcome TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (request_id, attempt));
        CREATE TABLE IF NOT EXISTS session_leases (
          session TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL,
          acquired_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL);`);
      // backfill attempt history for v1 rows that were signed before attempts existed
      db.exec(`INSERT OR IGNORE INTO payment_attempts (request_id, attempt, tx_hash, nonce, calldata_hash,
          sign_block, created_at, updated_at)
        SELECT request_id, 1, tx_hash, nonce, calldata_hash, sign_block, created_at, updated_at
        FROM payment_journal WHERE tx_hash IS NOT NULL AND nonce IS NOT NULL;`);
    });
  }

  /**
   * Runs `fn` atomically. Top level: BEGIN IMMEDIATE (takes the write lock up front, so a read-then-write
   * cannot be interleaved by another process). Nested: a SAVEPOINT. On a Durable Object: transactionSync().
   */
  tx<T>(fn: () => T): T {
    // Cloudflare Durable Object SQLite refuses explicit BEGIN/SAVEPOINT; its transactionSync() is atomic and
    // nests (as savepoints). Node's DatabaseSync has no transactionSync, so the plugin path below is unchanged.
    const ts = (this.db as unknown as { transactionSync?: <R>(f: () => R) => R }).transactionSync;
    if (typeof ts === "function") return ts.call(this.db, fn) as T;
    const top = this.depth === 0;
    const sp = `sp${this.depth}`;
    this.db.exec(top ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      this.db.exec(top ? "COMMIT" : `RELEASE ${sp}`);
      return out;
    } catch (e) {
      this.depth--;
      this.db.exec(top ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }

  // ------------------------------------------------------------------ session lease
  /**
   * Takes (or renews) the session's payment lease if it is free, expired, or already ours. A lease is
   * only ever taken over after it EXPIRED; its old holder may still be alive, which is why every
   * payment-creating write is fenced by `assertLease` in the same transaction.
   */
  acquireLease(session: string, owner: string, ttlMs: number): boolean {
    const s = session.toLowerCase();
    return this.tx(() => {
      const t = Date.now();
      const cur = this.db
        .prepare("SELECT owner, expires_at_ms FROM session_leases WHERE session = ?")
        .get(s) as { owner: string; expires_at_ms: number } | undefined;
      if (cur && cur.owner !== owner && Number(cur.expires_at_ms) > t) return false;
      this.db
        .prepare(
          `INSERT INTO session_leases (session, owner, pid, acquired_at_ms, expires_at_ms) VALUES (?,?,?,?,?)
           ON CONFLICT(session) DO UPDATE SET owner=excluded.owner, pid=excluded.pid,
             acquired_at_ms=excluded.acquired_at_ms, expires_at_ms=excluded.expires_at_ms`,
        )
        .run(s, owner, process.pid, t, t + ttlMs);
      return true;
    });
  }

  /** Extends our own unexpired lease. False if it expired or was taken over. */
  renewLease(session: string, owner: string, ttlMs: number): boolean {
    return this.tx(() => {
      const t = Date.now();
      const r = this.db
        .prepare(
          "UPDATE session_leases SET expires_at_ms = ? WHERE session = ? AND owner = ? AND expires_at_ms > ?",
        )
        .run(t + ttlMs, session.toLowerCase(), owner, t);
      return Number(r.changes) === 1;
    });
  }

  releaseLease(session: string, owner: string): void {
    this.tx(() =>
      this.db
        .prepare("DELETE FROM session_leases WHERE session = ? AND owner = ?")
        .run(session.toLowerCase(), owner),
    );
  }

  holdsLease(session: string, owner: string): boolean {
    const r = this.db
      .prepare("SELECT owner, expires_at_ms FROM session_leases WHERE session = ?")
      .get(session.toLowerCase()) as { owner: string; expires_at_ms: number } | undefined;
    return !!r && r.owner === owner && Number(r.expires_at_ms) > Date.now();
  }

  private assertLease(session: string, owner: string): void {
    if (!this.holdsLease(session, owner)) throw new LeaseLostError(session);
  }

  // ------------------------------------------------------------------ rows
  insertQuoted(r: NewJournalRow, fence?: string): void {
    this.tx(() => {
      if (fence !== undefined) {
        this.assertLease(r.session, fence);
        // admission check and insert are one transaction: no window for a second quote
        const open = this.unresolved(r.session)[0];
        if (open) throw new UnresolvedExistsError(open);
      }
      const t = now();
      this.db
        .prepare(
          `INSERT INTO payment_journal (request_id, session, runtime, resource, provider_url, chain_id, vault,
           service_id, service_version, amount_raw, payee, state, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,'quoted',?,?)`,
        )
        .run(
          r.requestId.toLowerCase(),
          r.session.toLowerCase(),
          r.runtime,
          r.resource,
          r.providerUrl,
          r.chainId,
          r.vault.toLowerCase(),
          r.serviceId.toLowerCase(),
          r.serviceVersion,
          r.amountRaw,
          r.payee.toLowerCase(),
          t,
          t,
        );
      this.log(r.requestId, null, "quoted");
    });
  }

  /**
   * Guarded transition: only applies if the row is currently in one of `from`. Returns false
   * otherwise (concurrent or stale transition), so callers never overwrite a newer state. The state
   * change and its history entry commit together. A transition to `signed` also appends the attempt
   * to `payment_attempts`. With `fence`, it commits only while that owner holds the session lease
   * (throws LeaseLostError otherwise) and, for `signed`, only if no OTHER row of the session is unresolved.
   */
  transition(
    requestId: string,
    from: readonly TransactionState[],
    to: TransactionState,
    fields: TransitionFields = {},
    fence?: string,
  ): boolean {
    return this.tx(() => {
      const cur = this.get(requestId);
      if (!cur || !from.includes(cur.state)) return false;
      if (fence !== undefined) {
        this.assertLease(cur.session, fence);
        if (to === "signed") {
          const other = this.unresolved(cur.session).find((r) => r.requestId !== cur.requestId);
          if (other) throw new UnresolvedExistsError(other);
        }
      }
      const sets = ["state = ?", "updated_at = ?"];
      const vals: (string | number | null)[] = [to, now()];
      const col: Record<string, string> = {
        calldataHash: "calldata_hash",
        nonce: "nonce",
        gas: "gas",
        feePerGas: "fee_per_gas",
        txHash: "tx_hash",
        signBlock: "sign_block",
        reason: "reason",
      };
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined) continue;
        sets.push(`${col[k]} = ?`);
        vals.push(k === "txHash" && typeof v === "string" ? v.toLowerCase() : (v as string | number | null));
      }
      const newAttempt = to === "signed" && fields.txHash ? cur.attempt + 1 : undefined;
      if (newAttempt !== undefined) {
        sets.push("attempt = ?");
        vals.push(newAttempt);
      }
      const res = this.db
        .prepare(
          `UPDATE payment_journal SET ${sets.join(", ")} WHERE request_id = ? AND state IN (${from.map(() => "?").join(",")})`,
        )
        .run(...vals, requestId.toLowerCase(), ...from);
      if (Number(res.changes) !== 1) return false;
      if (newAttempt !== undefined && fields.txHash && fields.nonce !== undefined && fields.nonce !== null) {
        const t = now();
        this.db
          .prepare(
            `INSERT INTO payment_attempts (request_id, attempt, tx_hash, nonce, calldata_hash, sign_block,
             created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
          )
          .run(
            requestId.toLowerCase(),
            newAttempt,
            fields.txHash.toLowerCase(),
            fields.nonce,
            fields.calldataHash ?? null,
            fields.signBlock ?? null,
            t,
            t,
          );
      }
      this.log(requestId, cur.state, to, fields.reason ?? undefined);
      return true;
    });
  }

  /** Updates the reason of a row that stays in its state (no history entry if unchanged). */
  setReason(requestId: string, state: TransactionState, reason: string): void {
    this.tx(() => {
      const cur = this.get(requestId);
      if (!cur || cur.state !== state || cur.reason === reason) return;
      this.db
        .prepare("UPDATE payment_journal SET reason = ?, updated_at = ? WHERE request_id = ? AND state = ?")
        .run(reason, now(), requestId.toLowerCase(), state);
      this.log(requestId, state, state, reason);
    });
  }

  /** Records chain evidence for one attempt (append-only fields; never changes its hash or nonce). */
  noteAttempt(
    txHash: string,
    e: Partial<Pick<AttemptRow, "receiptStatus" | "receiptBlockNumber" | "receiptBlockHash" | "outcome">>,
  ): void {
    this.tx(() => {
      const sets: string[] = ["updated_at = ?"];
      const vals: (string | number | null)[] = [now()];
      const col = {
        receiptStatus: "receipt_status",
        receiptBlockNumber: "receipt_block_number",
        receiptBlockHash: "receipt_block_hash",
        outcome: "outcome",
      } as const;
      for (const [k, v] of Object.entries(e)) {
        if (v === undefined) continue;
        sets.push(`${col[k as keyof typeof col]} = ?`);
        vals.push(v);
      }
      this.db
        .prepare(`UPDATE payment_attempts SET ${sets.join(", ")} WHERE tx_hash = ?`)
        .run(...vals, txHash.toLowerCase());
    });
  }

  attempts(requestId: string): AttemptRow[] {
    return (
      this.db
        .prepare("SELECT * FROM payment_attempts WHERE request_id = ? ORDER BY attempt")
        .all(requestId.toLowerCase()) as Array<Record<string, unknown>>
    ).map((r) => {
      const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
      return {
        requestId: String(r.request_id),
        attempt: Number(r.attempt),
        txHash: String(r.tx_hash),
        nonce: Number(r.nonce),
        calldataHash: s("calldata_hash"),
        signBlock: s("sign_block"),
        receiptStatus: s("receipt_status"),
        receiptBlockNumber: s("receipt_block_number"),
        receiptBlockHash: s("receipt_block_hash"),
        outcome: s("outcome"),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      };
    });
  }

  get(requestId: string): JournalRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM payment_journal WHERE request_id = ?")
      .get(requestId.toLowerCase()) as Record<string, unknown> | undefined;
    return r ? map(r) : undefined;
  }

  /** Rows that may have charged the session and are not settled: they block new quotes. */
  unresolved(session: string): JournalRow[] {
    return this.bySession(session, UNRESOLVED_STATES);
  }

  /** Pre-signing rows left behind by a crash; nothing was signed, so they can be closed safely. */
  abandonedPreSign(session: string): JournalRow[] {
    return this.bySession(session, PRE_SIGN_STATES);
  }

  transitions(requestId: string): Array<{ from: string | null; to: string; note: string | null }> {
    return (
      this.db
        .prepare(
          "SELECT from_state, to_state, note FROM payment_journal_transitions WHERE request_id = ? ORDER BY id",
        )
        .all(requestId.toLowerCase()) as Array<Record<string, unknown>>
    ).map((r) => ({
      from: (r.from_state as string | null) ?? null,
      to: String(r.to_state),
      note: (r.note as string | null) ?? null,
    }));
  }

  private bySession(session: string, s: readonly TransactionState[]): JournalRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM payment_journal WHERE session = ? AND state IN (${s.map(() => "?").join(",")})
           ORDER BY created_at, rowid`,
        )
        .all(session.toLowerCase(), ...s) as Array<Record<string, unknown>>
    ).map(map);
  }

  private log(requestId: string, from: TransactionState | null, to: TransactionState, note?: string) {
    this.db
      .prepare(
        "INSERT INTO payment_journal_transitions (request_id, from_state, to_state, at, note) VALUES (?,?,?,?,?)",
      )
      .run(requestId.toLowerCase(), from, to, now(), note ?? null);
  }
}

function map(r: Record<string, unknown>): JournalRow {
  const s = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
  return {
    requestId: String(r.request_id),
    session: String(r.session),
    runtime: String(r.runtime),
    resource: String(r.resource),
    providerUrl: String(r.provider_url),
    chainId: Number(r.chain_id),
    vault: String(r.vault),
    serviceId: String(r.service_id),
    serviceVersion: Number(r.service_version),
    amountRaw: String(r.amount_raw),
    payee: String(r.payee),
    state: r.state as TransactionState,
    calldataHash: s("calldata_hash"),
    nonce: r.nonce === null || r.nonce === undefined ? null : Number(r.nonce),
    gas: s("gas"),
    feePerGas: s("fee_per_gas"),
    txHash: s("tx_hash"),
    signBlock: s("sign_block"),
    reason: s("reason"),
    attempt: r.attempt === undefined || r.attempt === null ? 0 : Number(r.attempt),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
