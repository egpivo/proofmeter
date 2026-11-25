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
  }
  insert(q: Omit<QuoteRow, "status" | "txHash" | "deliveredAt" | "responseJson">): void {
    this.db
      .prepare(
        `INSERT INTO quotes (request_id, resource, service_id, amount_raw, service_version, payee, issued_at, status)
         VALUES (?,?,?,?,?,?,?,'issued')`,
      )
      .run(
        q.requestId.toLowerCase(),
        q.resource,
        q.serviceId,
        q.amountRaw,
        q.serviceVersion,
        q.payee,
        q.issuedAt,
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
  };
}
