import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type Address, getAddress } from "viem";

/**
 * Read-only view of the Tenant Registry (written only by the tenant API). Each check opens a fresh
 * read-only connection, so a revoked session or disabled tenant is refused on the very next quote or
 * claim. A registry in WAL mode, with sidecars, or missing fails closed (nothing is "registered").
 */
export function tenantRegistryReader(path: string): {
  isRegisteredVault(vault: Address): boolean;
  isActiveSession(vault: Address, session: Address): boolean;
} {
  const read = <T>(fn: (db: DatabaseSync) => T, fallback: T): T => {
    if (!existsSync(path) || existsSync(`${path}-wal`) || existsSync(`${path}-shm`)) return fallback;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { readOnly: true });
      const m = (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
      if (m.toLowerCase() !== "delete") return fallback;
      return fn(db);
    } catch {
      return fallback;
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
        false,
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
        false,
      ),
  };
}
