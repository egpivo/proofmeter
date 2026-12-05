import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { type Address, getAddress, type Hex } from "viem";
import {
  INTENT_TTL_SEC,
  type IntentStatus,
  type IntentView,
  intentHash,
  intentViewIsConsistent,
  type QuoteBinding,
  quoteHash,
} from "../approval.js";
import { atomic } from "../sqlite-tx.js";

/**
 * P1 payment intents and Owner approvals (SQLite, its own database file). Written by the Provider (create,
 * consume) and the Tenant API (approve, reject); never by an agent directly. Every state change is ONE
 * conditional UPDATE (`WHERE status = <expected>`) inside a transaction, so of any number of concurrent
 * callers exactly one wins a transition. Rows are never deleted or re-opened: approved -> consumed is final,
 * and a rejected or expired intent can never be approved or consumed.
 *
 * Rollback journal (journal_mode=DELETE) like the tenant registry, so separate Node processes and the
 * Durable Object adapter share the same semantics.
 */
export class ApprovalError extends Error {
  constructor(
    readonly code:
      | "intent_not_found"
      | "intent_conflict"
      | "intent_hash_mismatch"
      | "intent_expired"
      | "intent_rejected"
      | "intent_not_approved"
      | "intent_already_consumed"
      | "intent_already_decided"
      | "intent_integrity",
    message?: string,
  ) {
    super(message ?? code);
    this.name = "ApprovalError";
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS payment_intents (
  intent_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) = 66),
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval','approved','rejected','expired','consumed')),
  intent_hash TEXT NOT NULL CHECK (length(intent_hash) = 66),
  quote_hash TEXT NOT NULL CHECK (length(quote_hash) = 66),
  chain_id INTEGER NOT NULL,
  vault TEXT NOT NULL CHECK (length(vault) = 42),
  session TEXT NOT NULL CHECK (length(session) = 42),
  token TEXT NOT NULL CHECK (length(token) = 42),
  amount_raw TEXT NOT NULL,
  payee TEXT NOT NULL CHECK (length(payee) = 42),
  service_id TEXT NOT NULL CHECK (length(service_id) = 66),
  service_version INTEGER NOT NULL,
  resource TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER, decided_by TEXT,
  consumed_at INTEGER);
CREATE INDEX IF NOT EXISTS payment_intents_vault ON payment_intents(vault, status, created_at);`;

const COLS = `intent_id, request_id, status, intent_hash, quote_hash, chain_id, vault, session, token, amount_raw,
  payee, service_id, service_version, resource, issued_at, created_at, expires_at, decided_at, consumed_at`;

type Row = Record<string, string | number | null>;

function view(r: Row): IntentView {
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    intentId: String(r.intent_id),
    status: String(r.status) as IntentStatus,
    intentHash: String(r.intent_hash),
    quoteHash: String(r.quote_hash),
    chainId: Number(r.chain_id),
    vault: String(r.vault),
    session: String(r.session),
    requestId: String(r.request_id),
    token: String(r.token),
    amountRaw: String(r.amount_raw),
    payee: String(r.payee),
    serviceId: String(r.service_id),
    serviceVersion: Number(r.service_version),
    resource: String(r.resource),
    issuedAt: String(r.issued_at),
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    decidedAt: n(r.decided_at),
    consumedAt: n(r.consumed_at),
  };
}

export interface ApprovalStoreOptions {
  /** Seconds, for tests. */
  now?: () => number;
  ttlSec?: number;
}

export class ApprovalStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(path: string, o: ApprovalStoreOptions = {}) {
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.ttl = o.ttlSec ?? INTENT_TTL_SEC;
    this.db = new DatabaseSync(path);
    const m = (this.db.prepare("PRAGMA journal_mode=DELETE").get() as { journal_mode: string }).journal_mode;
    if (m.toLowerCase() !== "delete") throw new Error("approval store requires journal_mode=DELETE");
    this.db.exec(`PRAGMA busy_timeout=5000; ${SCHEMA}`);
  }

  close(): void {
    this.db.close();
  }

  private row(where: string, v: string): Row | undefined {
    return this.db.prepare(`SELECT ${COLS} FROM payment_intents WHERE ${where} = ?`).get(v) as
      | Row
      | undefined;
  }

  /** Marks an awaiting intent past its expiry as expired (idempotent); returns the current view. */
  private settle(r: Row): IntentView {
    if (r.status === "awaiting_approval" || r.status === "approved") {
      if (Number(r.expires_at) <= this.now()) {
        this.db
          .prepare("UPDATE payment_intents SET status = 'expired' WHERE intent_id = ? AND status = ?")
          .run(String(r.intent_id), String(r.status));
        return view({ ...r, status: "expired" });
      }
    }
    return view(r);
  }

  /**
   * Creates the intent for a Provider quote (server-side only). Idempotent per requestId when the quote is
   * identical; a different quote under the same requestId is a conflict.
   */
  createForQuote(q: QuoteBinding & { session: Address }): IntentView {
    return atomic(this.db, () => {
      const qh = quoteHash(q);
      const existing = this.row("request_id", q.requestId.toLowerCase());
      if (existing) {
        if (
          String(existing.quote_hash) !== qh ||
          getAddress(String(existing.session)) !== getAddress(q.session)
        )
          throw new ApprovalError("intent_conflict");
        return this.settle(existing);
      }
      const createdAt = this.now();
      const expiresAt = createdAt + this.ttl;
      const f = {
        ...q,
        vault: getAddress(q.vault),
        session: getAddress(q.session),
        token: getAddress(q.token),
        payee: getAddress(q.payee),
        requestId: q.requestId.toLowerCase() as Hex,
        serviceId: q.serviceId.toLowerCase() as Hex,
        quoteHash: qh,
        expiresAt,
      };
      const ih = intentHash(f);
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO payment_intents (intent_id, request_id, status, intent_hash, quote_hash, chain_id, vault,
             session, token, amount_raw, payee, service_id, service_version, resource, issued_at, created_at,
             expires_at) VALUES (?, ?, 'awaiting_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          f.requestId,
          ih,
          qh,
          f.chainId,
          f.vault,
          f.session,
          f.token,
          f.amountRaw,
          f.payee,
          f.serviceId,
          f.serviceVersion,
          f.resource,
          f.issuedAt,
          createdAt,
          expiresAt,
        );
      return view(this.row("intent_id", id) as Row);
    });
  }

  byRequestId(requestId: string): IntentView | undefined {
    const r = this.row("request_id", requestId.toLowerCase());
    return r ? this.settle(r) : undefined;
  }

  byId(intentId: string): IntentView | undefined {
    const r = this.row("intent_id", intentId);
    return r ? this.settle(r) : undefined;
  }

  /** Intents of one vault, newest first (Owner Dashboard). */
  forVault(vault: Address, limit = 50): IntentView[] {
    const rows = this.db
      .prepare(`SELECT ${COLS} FROM payment_intents WHERE vault = ? ORDER BY created_at DESC LIMIT ?`)
      .all(getAddress(vault), Math.min(Math.max(limit, 1), 200)) as Row[];
    return rows.map((r) => this.settle(r));
  }

  /**
   * Owner decision. The caller (Tenant API) has already established that `decidedBy` is the authenticated
   * Owner of `vault`. `expectedHash` must equal the stored intentHash: the Owner approves exactly what was
   * displayed, never a changed intent.
   */
  decide(
    intentId: string,
    o: { vault: Address; decidedBy: string; expectedHash: string; approve: boolean },
  ): IntentView {
    return atomic(this.db, () => {
      const r = this.row("intent_id", intentId);
      if (!r || getAddress(String(r.vault)) !== getAddress(o.vault))
        throw new ApprovalError("intent_not_found");
      const cur = this.settle(r);
      if (!intentViewIsConsistent(cur)) throw new ApprovalError("intent_integrity");
      if (cur.intentHash.toLowerCase() !== o.expectedHash.toLowerCase())
        throw new ApprovalError("intent_hash_mismatch");
      if (cur.status === "expired") throw new ApprovalError("intent_expired");
      if (cur.status !== "awaiting_approval") throw new ApprovalError("intent_already_decided");
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET status = ?, decided_at = ?, decided_by = ?
           WHERE intent_id = ? AND status = 'awaiting_approval' AND intent_hash = ? AND expires_at > ?`,
        )
        .run(
          o.approve ? "approved" : "rejected",
          this.now(),
          o.decidedBy,
          intentId,
          cur.intentHash,
          this.now(),
        );
      if (Number(res.changes) !== 1) throw new ApprovalError("intent_already_decided");
      return view(this.row("intent_id", intentId) as Row);
    });
  }

  /**
   * Single-use consumption before signing. Succeeds for exactly one caller: approved, unexpired, and the
   * caller's independently computed intentHash equals the stored one.
   */
  consume(requestId: string, expectedHash: string): IntentView {
    return atomic(this.db, () => {
      const r = this.row("request_id", requestId.toLowerCase());
      if (!r) throw new ApprovalError("intent_not_found");
      const cur = this.settle(r);
      if (!intentViewIsConsistent(cur)) throw new ApprovalError("intent_integrity");
      if (cur.intentHash.toLowerCase() !== expectedHash.toLowerCase())
        throw new ApprovalError("intent_hash_mismatch");
      if (cur.status === "consumed") throw new ApprovalError("intent_already_consumed");
      if (cur.status === "rejected") throw new ApprovalError("intent_rejected");
      if (cur.status === "expired") throw new ApprovalError("intent_expired");
      if (cur.status !== "approved") throw new ApprovalError("intent_not_approved");
      const res = this.db
        .prepare(
          `UPDATE payment_intents SET status = 'consumed', consumed_at = ?
           WHERE request_id = ? AND status = 'approved' AND intent_hash = ? AND expires_at > ?`,
        )
        .run(this.now(), cur.requestId, cur.intentHash, this.now());
      if (Number(res.changes) !== 1) throw new ApprovalError("intent_already_consumed");
      return view(this.row("request_id", cur.requestId) as Row);
    });
  }
}
