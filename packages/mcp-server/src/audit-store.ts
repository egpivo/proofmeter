import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type AuditRecord, AuditRecordSchema } from "@proofmeter/shared";

export type AuditStoreOptions = {
  /**
   * Open an existing database with SQLite read-only (no WAL pragma, no CREATE, no fallback).
   * Missing files fail closed. Does not use immutable=1.
   */
  readOnly?: boolean;
};

/** Local record of audits this runtime received, for get_receipts. Re-verified on read. */
export class AuditStore {
  readonly db: DatabaseSync;
  readonly readOnly: boolean;

  constructor(path: string, opts: AuditStoreOptions = {}) {
    this.readOnly = opts.readOnly === true;
    if (this.readOnly) {
      if (!existsSync(path)) {
        throw new Error(
          `proofmeter plugin: audit database does not exist (${path}); plugin will not create it`,
        );
      }
      this.db = new DatabaseSync(path, { readOnly: true });
      return;
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS audits (request_id TEXT PRIMARY KEY, tx_hash TEXT NOT NULL, session TEXT NOT NULL,
        stored_at INTEGER NOT NULL, audit_json TEXT NOT NULL);`);
  }

  static openReadOnly(path: string): AuditStore {
    return new AuditStore(path, { readOnly: true });
  }

  put(a: AuditRecord): void {
    if (this.readOnly) throw new Error("proofmeter plugin: audit store is read-only");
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
    if (!this.hasAuditsTable()) return undefined;
    const r = this.db
      .prepare("SELECT audit_json FROM audits WHERE request_id = ?")
      .get(requestId.toLowerCase()) as { audit_json: string } | undefined;
    return r ? AuditRecordSchema.parse(JSON.parse(r.audit_json)) : undefined;
  }
  listForSession(session: string, limit = 50): AuditRecord[] {
    if (!this.hasAuditsTable()) return [];
    const rows = this.db
      .prepare("SELECT audit_json FROM audits WHERE session = ? ORDER BY stored_at DESC, rowid DESC LIMIT ?")
      .all(session.toLowerCase(), limit) as Array<{ audit_json: string }>;
    return rows.map((r) => AuditRecordSchema.parse(JSON.parse(r.audit_json)));
  }
  close(): void {
    this.db.close();
  }

  private hasAuditsTable(): boolean {
    const r = this.db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'audits'")
      .get() as { ok: number } | undefined;
    return r !== undefined;
  }
}
