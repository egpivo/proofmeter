import { DatabaseSync } from "node:sqlite";
import { type PaymentAttempt, PaymentAttemptSchema, type TelemetrySink } from "../telemetry.js";

/** SQLite-backed payment-attempt telemetry (node:sqlite, WAL; safe to share between local processes). */
export class TelemetryStore implements TelemetrySink {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS payment_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, source TEXT NOT NULL, stage TEXT NOT NULL,
        outcome TEXT NOT NULL, runtime TEXT NOT NULL, session TEXT NOT NULL, service_id TEXT, request_id TEXT,
        amount_raw TEXT, tx_hash TEXT, reason TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS payment_attempts_ts ON payment_attempts(ts);`);
    const cols = this.db.prepare("PRAGMA table_info(payment_attempts)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "chain_ts"))
      this.db.exec("ALTER TABLE payment_attempts ADD COLUMN chain_ts INTEGER");
  }
  record(a: PaymentAttempt): void {
    const v = PaymentAttemptSchema.parse(a);
    this.db
      .prepare(
        `INSERT INTO payment_attempts (ts, source, stage, outcome, runtime, session, service_id, request_id,
         amount_raw, tx_hash, reason, detail, chain_ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        v.ts,
        v.source,
        v.stage,
        v.outcome,
        v.runtime,
        v.session,
        v.serviceId ?? null,
        v.requestId ?? null,
        v.amountRaw ?? null,
        v.txHash ?? null,
        v.reason ?? null,
        v.detail ?? null,
        v.chainTs ?? null,
      );
  }
  list(sinceTs = 0): PaymentAttempt[] {
    const rows = this.db
      .prepare("SELECT * FROM payment_attempts WHERE ts >= ? ORDER BY id")
      .all(sinceTs) as Record<string, unknown>[];
    return rows.map((r) =>
      PaymentAttemptSchema.parse(
        Object.fromEntries(
          Object.entries({
            ts: r.ts,
            source: r.source,
            stage: r.stage,
            outcome: r.outcome,
            runtime: r.runtime,
            session: r.session,
            serviceId: r.service_id,
            requestId: r.request_id,
            amountRaw: r.amount_raw,
            txHash: r.tx_hash,
            reason: r.reason,
            detail: r.detail,
            chainTs: r.chain_ts,
          }).filter(([, v]) => v !== null),
        ),
      ),
    );
  }
  close(): void {
    this.db.close();
  }
}
