import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tenantRegistryReader } from "./tenant-registry.js";

/**
 * Provider operating mode, chosen EXPLICITLY (PROOFMETER_PROVIDER_MODE). There is no default and no
 * fallback: a multi-tenant deployment that loses its registry setting must not start as a single-vault
 * Provider that quotes for the configured legacy vault.
 */
export type ProviderMode = "multi-tenant" | "single-vault";

export class ProviderStartupError extends Error {}

/** Columns the Provider's registry reader depends on (written by @proofmeter/tenant). */
const REQUIRED_COLUMNS: Record<string, string[]> = {
  tenants: ["tenant_id", "owner_address", "disabled_at"],
  vaults: ["vault_address", "tenant_id", "suspended_at"],
  agent_sessions: ["session_address", "vault_address", "revoked_at"],
};

/**
 * Opens the tenant registry read-only and checks it is usable: present, readable, rollback journal
 * (no WAL sidecars), and every table and column the reader queries exists. Throws ProviderStartupError.
 */
export function assertTenantRegistry(path: string): void {
  if (!existsSync(path)) throw new ProviderStartupError(`tenant registry not found: ${path}`);
  if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`))
    throw new ProviderStartupError("tenant registry has WAL sidecars; it must use journal_mode=DELETE");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const m = (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
    if (m.toLowerCase() !== "delete")
      throw new ProviderStartupError(`tenant registry journal_mode=${m}; DELETE is required`);
    for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
      const have = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
      );
      if (have.size === 0) throw new ProviderStartupError(`tenant registry is missing table ${table}`);
      const missing = cols.filter((c) => !have.has(c));
      if (missing.length)
        throw new ProviderStartupError(`tenant registry ${table} lacks ${missing.join(", ")}`);
    }
    db.prepare("SELECT count(*) FROM agent_sessions").get(); // a real read, not just the header
  } catch (e) {
    if (e instanceof ProviderStartupError) throw e;
    throw new ProviderStartupError(
      `tenant registry is not readable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`,
    );
  } finally {
    db?.close();
  }
}

export interface ResolvedMode {
  mode: ProviderMode;
  multiVault?: ReturnType<typeof tenantRegistryReader>;
}

/** Resolves the mode from the environment, or throws. */
export function resolveProviderMode(env: NodeJS.ProcessEnv): ResolvedMode {
  const raw = env.PROOFMETER_PROVIDER_MODE;
  const registry = env.PROOFMETER_TENANT_REGISTRY_DB;
  if (raw === undefined || raw === "")
    throw new ProviderStartupError(
      "PROOFMETER_PROVIDER_MODE is required: multi-tenant (production) or single-vault (legacy demo)",
    );
  if (raw === "single-vault") {
    if (registry)
      throw new ProviderStartupError(
        "PROOFMETER_TENANT_REGISTRY_DB is set but PROOFMETER_PROVIDER_MODE=single-vault; refusing an ambiguous configuration",
      );
    return { mode: "single-vault" };
  }
  if (raw === "multi-tenant") {
    if (!registry) throw new ProviderStartupError("multi-tenant mode requires PROOFMETER_TENANT_REGISTRY_DB");
    assertTenantRegistry(registry);
    return { mode: "multi-tenant", multiVault: tenantRegistryReader(registry) };
  }
  throw new ProviderStartupError(`unknown PROOFMETER_PROVIDER_MODE: ${raw}`);
}
