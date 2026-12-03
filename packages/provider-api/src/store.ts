import { DatabaseSync } from "node:sqlite";

export interface QuoteRow {
  requestId: string;
  resource: string;
  serviceId: string;
  amountRaw: string;
  serviceVersion: number;
  payee: string;
  issuedAt: string;
  status: "issued" | "delivered";
  txHash: string | null;
  deliveredAt: string | null;
  responseJson: string | null;
  /** Multi-tenant: the vault and session this quote is bound to (null for legacy single-vault quotes). */
  vault: string | null;
  session: string | null;
}

/** Persistent quote and delivery state. A tx hash can settle at most one quote (UNIQUE). */
export class QuoteStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS quotes (
        request_id TEXT PRIMARY KEY, resource TEXT NOT NULL, service_id TEXT NOT NULL, amount_raw TEXT NOT NULL,
        service_version INTEGER NOT NULL, payee TEXT NOT NULL, issued_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('issued','delivered')),
        tx_hash TEXT UNIQUE, delivered_at TEXT, response_json TEXT);`);
    // migration (additive): multi-tenant quote binding columns, nullable for existing rows
    const cols = (this.db.prepare("PRAGMA table_info(quotes)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    if (!cols.includes("vault")) this.db.exec("ALTER TABLE quotes ADD COLUMN vault TEXT");
    if (!cols.includes("session")) this.db.exec("ALTER TABLE quotes ADD COLUMN session TEXT");
    // retention: set once the claim path has RPC-verified a real on-chain payment for this quote
    if (!cols.includes("payment_seen_at")) this.db.exec("ALTER TABLE quotes ADD COLUMN payment_seen_at TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS quotes_issued_age ON quotes(status, issued_at)");
  }
  insert(
    q: Omit<QuoteRow, "status" | "txHash" | "deliveredAt" | "responseJson" | "vault" | "session"> & {
      vault?: string;
      session?: string;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO quotes (request_id, resource, service_id, amount_raw, service_version, payee, issued_at, status,
           vault, session)
         VALUES (?,?,?,?,?,?,?,'issued',?,?)`,
      )
      .run(
        q.requestId.toLowerCase(),
        q.resource,
        q.serviceId,
        q.amountRaw,
        q.serviceVersion,
        q.payee,
        q.issuedAt,
        q.vault?.toLowerCase() ?? null,
        q.session?.toLowerCase() ?? null,
      );
  }
  get(requestId: string): QuoteRow | undefined {
    const r = this.db.prepare("SELECT * FROM quotes WHERE request_id = ?").get(requestId.toLowerCase()) as
      | Record<string, unknown>
      | undefined;
    return r ? map(r) : undefined;
  }
  byTx(txHash: string): QuoteRow | undefined {
    const r = this.db.prepare("SELECT * FROM quotes WHERE tx_hash = ?").get(txHash.toLowerCase()) as
      | Record<string, unknown>
      | undefined;
    return r ? map(r) : undefined;
  }
  /** Atomically settles an issued quote. Returns false if it was already settled (race / replay). */
  markDelivered(requestId: string, txHash: string, deliveredAt: string, responseJson: string): boolean {
    try {
      const res = this.db
        .prepare(
          `UPDATE quotes SET status='delivered', tx_hash=?, delivered_at=?, response_json=?
           WHERE request_id=? AND status='issued'`,
        )
        .run(txHash.toLowerCase(), deliveredAt, responseJson, requestId.toLowerCase());
      return Number(res.changes) === 1;
    } catch {
      return false; // UNIQUE(tx_hash) violation: tx already settled another quote
    }
  }
  /**
   * Marks that a confirmed on-chain payment for this quote was RPC-verified. Such a quote is never purged,
   * even while it is still `issued` (for example held for H5 explorer evidence): it is needed for recovery.
   */
  markPaymentSeen(requestId: string, at: string): void {
    this.db
      .prepare("UPDATE quotes SET payment_seen_at = COALESCE(payment_seen_at, ?) WHERE request_id = ?")
      .run(at, requestId.toLowerCase());
  }
  /**
   * Deletes at most `limit` quotes that were issued before `cutoffIso`, never claimed (status `issued`,
   * no tx hash) and never seen paid. Delivered quotes (idempotent replay, audits, tx uniqueness) and any
   * quote with verified payment evidence are kept. Bounded: one indexed DELETE of at most `limit` rows.
   */
  purgeStaleIssued(cutoffIso: string, limit: number): number {
    const r = this.db
      .prepare(
        `DELETE FROM quotes WHERE rowid IN (
           SELECT rowid FROM quotes
           WHERE status = 'issued' AND issued_at < ? AND tx_hash IS NULL AND payment_seen_at IS NULL
           ORDER BY issued_at LIMIT ?)`,
      )
      .run(cutoffIso, limit);
    return Number(r.changes);
  }
  count(): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM quotes").get() as { n: number }).n);
  }
  close(): void {
    this.db.close();
  }
}

function map(r: Record<string, unknown>): QuoteRow {
  return {
    requestId: String(r.request_id),
    resource: String(r.resource),
    serviceId: String(r.service_id),
    amountRaw: String(r.amount_raw),
    serviceVersion: Number(r.service_version),
    payee: String(r.payee),
    issuedAt: String(r.issued_at),
    status: r.status as QuoteRow["status"],
    txHash: (r.tx_hash as string | null) ?? null,
    deliveredAt: (r.delivered_at as string | null) ?? null,
    responseJson: (r.response_json as string | null) ?? null,
    vault: (r.vault as string | null) ?? null,
    session: (r.session as string | null) ?? null,
  };
}
