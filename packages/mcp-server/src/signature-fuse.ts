import type { DatabaseSync } from "node:sqlite";

/**
 * Persistent signature fuse: at most `limit` payment signatures for one session, ever, counted in SQLite so
 * a process or Durable Object restart does not reset it. A local safety fuse only; the PolicyVault's caps,
 * expiry and revocation remain the authority. Each consume is one conditional UPDATE, so concurrent callers
 * on the same database can never exceed the limit. Counted before signing is attempted (conservative).
 */
export interface SignatureFuse {
  readonly limit: number;
  /** True and counted if a signature may be attempted; false once the limit is reached. */
  consume(): boolean;
  used(): number;
}

export function persistentSignatureFuse(db: DatabaseSync, session: string, limit: number): SignatureFuse {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("signature fuse limit must be a positive integer");
  const key = session.toLowerCase();
  db.exec(`CREATE TABLE IF NOT EXISTS signature_fuse (
    session TEXT PRIMARY KEY, used INTEGER NOT NULL CHECK (used >= 0))`);
  db.prepare("INSERT OR IGNORE INTO signature_fuse (session, used) VALUES (?, 0)").run(key);
  const used = () =>
    Number(
      (db.prepare("SELECT used FROM signature_fuse WHERE session = ?").get(key) as { used: number }).used,
    );
  return {
    limit,
    used,
    consume() {
      const r = db
        .prepare("UPDATE signature_fuse SET used = used + 1 WHERE session = ? AND used < ?")
        .run(key, limit);
      return Number(r.changes) === 1;
    },
  };
}
