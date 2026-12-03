import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type Address, getAddress } from "viem";

/**
 * The Tenant Registry could not be read right now (locked, I/O error, missing, wrong journal mode). This is
 * NOT "not registered": the Provider answers 503 so a paid claim is retried with the same requestId and
 * txHash instead of being turned into a permanent dispute.
 */
export class RegistryUnavailableError extends Error {
  constructor(detail: string) {
    super(`tenant registry unavailable: ${detail}`);
    this.name = "RegistryUnavailableError";
  }
}

/** Waits this long for the tenant API's write lock before a read is "unavailable". */
export const REGISTRY_BUSY_TIMEOUT_MS = 2_000;

/**
 * Read-only view of the Tenant Registry (written only by the tenant API). Each check opens a fresh
 * read-only connection, so a revoked session or disabled tenant is refused on the very next quote or
 * claim. Answers are tri-state: true / false are decisions from a readable registry; anything that prevents
 * a decision (missing file, WAL sidecars, unexpected journal mode, SQLITE_BUSY after the busy timeout, I/O
 * errors) THROWS RegistryUnavailableError. Schema problems are caught at startup (assertTenantRegistry).
 */
export function tenantRegistryReader(path: string): {
  isRegisteredVault(vault: Address): boolean;
  isActiveSession(vault: Address, session: Address): boolean;
} {
  const read = (fn: (db: DatabaseSync) => boolean): boolean => {
    if (!existsSync(path)) throw new RegistryUnavailableError("database missing");
    if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`))
      throw new RegistryUnavailableError("unexpected WAL sidecar");
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { readOnly: true });
      db.exec(`PRAGMA busy_timeout=${REGISTRY_BUSY_TIMEOUT_MS};`);
      const m = (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
      if (m.toLowerCase() !== "delete") throw new RegistryUnavailableError(`journal_mode ${m}`);
      return fn(db);
    } catch (e) {
      if (e instanceof RegistryUnavailableError) throw e;
      throw new RegistryUnavailableError(
        e instanceof Error ? (e.message.split("\n")[0] ?? "read failed") : "read failed",
      );
    } finally {
      db?.close();
    }
  };
  return {
    isRegisteredVault: (vault) =>
      read(
        (db) =>
          !!db
            .prepare(
              `SELECT 1 FROM vaults v JOIN tenants t ON t.tenant_id = v.tenant_id
               WHERE v.vault_address = ? AND t.disabled_at IS NULL AND t.owner_address IS NOT NULL
                 AND v.suspended_at IS NULL`,
            )
            .get(getAddress(vault)),
      ),
    isActiveSession: (vault, session) =>
      read(
        (db) =>
          !!db
            .prepare(
              `SELECT 1 FROM agent_sessions s JOIN vaults v ON v.vault_address = s.vault_address
               JOIN tenants t ON t.tenant_id = v.tenant_id
               WHERE s.session_address = ? AND s.vault_address = ? AND s.revoked_at IS NULL AND t.disabled_at IS NULL
                 AND v.suspended_at IS NULL`,
            )
            .get(getAddress(session), getAddress(vault)),
      ),
  };
}
