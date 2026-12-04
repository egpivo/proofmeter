/**
 * Runs `fn` atomically on a node:sqlite-compatible database. With a storage that provides transactionSync()
 * (the Cloudflare Durable Object adapter) that API is used, because explicit BEGIN/COMMIT is not allowed
 * there; otherwise BEGIN [IMMEDIATE] / COMMIT / ROLLBACK exactly as before. `fn` must be synchronous.
 */
export interface AtomicDb {
  exec(sql: string): void;
  transactionSync?: <T>(fn: () => T) => T;
}

export function atomic<T>(db: AtomicDb, fn: () => T, mode: "immediate" | "deferred" = "immediate"): T {
  if (typeof db.transactionSync === "function") return db.transactionSync(fn);
  db.exec(mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
