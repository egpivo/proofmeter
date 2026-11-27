import { DatabaseSync } from "node:sqlite";
import { type AuditRecord, AuditRecordSchema } from "@proofmeter/shared";

/** Local record of audits this runtime received, for get_receipts. Re-verified on read. */
export class AuditStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS audits (request_id TEXT PRIMARY KEY, tx_hash TEXT NOT NULL, session TEXT NOT NULL,
        stored_at INTEGER NOT NULL, audit_json TEXT NOT NULL);`);
  }
  put(a: AuditRecord): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO audits (request_id, tx_hash, session, stored_at, audit_json) VALUES (?,?,?,?,?)",
      )
      .run(
        a.requestId.toLowerCase(),
        a.transactionHash.toLowerCase(),
        a.session.toLowerCase(),
        Math.floor(Date.now() / 1000),
        JSON.stringify(a),
      );
  }
  get(requestId: string): AuditRecord | undefined {
    const r = this.db
      .prepare("SELECT audit_json FROM audits WHERE request_id = ?")
      .get(requestId.toLowerCase()) as { audit_json: string } | undefined;
    return r ? AuditRecordSchema.parse(JSON.parse(r.audit_json)) : undefined;
  }
  listForSession(session: string, limit = 50): AuditRecord[] {
    const rows = this.db
      .prepare("SELECT audit_json FROM audits WHERE session = ? ORDER BY stored_at DESC, rowid DESC LIMIT ?")
      .all(session.toLowerCase(), limit) as Array<{ audit_json: string }>;
    return rows.map((r) => AuditRecordSchema.parse(JSON.parse(r.audit_json)));
  }
  close(): void {
    this.db.close();
  }
}
