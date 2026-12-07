import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { atomic } from "@proofmeter/shared";
import { type Address, getAddress, type Hex, isAddress, isHex, recoverMessageAddress } from "viem";
import {
  buildSiweMessage,
  newNonce,
  parseSiweMessage,
  principalBinding,
  SIWE_STATEMENT,
  type SiweConfig,
} from "./siwe.js";

/**
 * Tenant Registry (Model A). Identity is the verified token principal `iss|sub` only — never email. A tenant
 * has exactly one proven Owner wallet, at most one active vault and at most one active Codex session per
 * vault. The database uses a rollback journal (journal_mode=DELETE) so read-only readers (Provider,
 * indexers) never create -wal/-shm sidecars. Every mutating method is a single transaction.
 */
export class RegistryError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "RegistryError";
  }
}

export interface Tenant {
  tenantId: string;
  principal: string;
  ownerAddress: Address | null;
  createdAt: number;
  disabledAt: number | null;
}
export interface VaultRecord {
  vaultAddress: Address;
  tenantId: string;
  deployTx: Hex;
  deployBlock: bigint;
  /** Canonical deployment block hash (T5); null for rows registered before it was recorded. */
  deployBlockHash: Hex | null;
  runtimeVerifiedAt: number;
  /** Set while the deployment fails re-verification (T5): the vault is not served and not quoted for. */
  suspendedAt: number | null;
  suspendedReason: string | null;
}
/** codex = local plugin signer (Codex Desktop); claude = hosted signer behind the remote MCP (Claude Web/Mobile). */
export type SessionRuntime = "codex" | "claude";
export type SessionCustody = "local_plugin" | "hosted";
/** The only runtime/custody pairs: Codex keeps its local key; the Claude session key is hosted. */
export const SESSION_KINDS = {
  codex: "local_plugin",
  claude: "hosted",
} as const satisfies Record<SessionRuntime, SessionCustody>;

/** A hosted session key sealed by the hosted key store (AES-256-GCM); never the plaintext key. */
export interface SealedHostedKey {
  sessionAddress: Address;
  vaultAddress: Address;
  chainId: number;
  kekId: string;
  iv: string;
  ciphertext: string;
}

export interface AgentSession {
  sessionAddress: Address;
  vaultAddress: Address;
  runtime: SessionRuntime;
  custody: SessionCustody;
  keystoreRef: string | null;
  createdAt: number;
  revokedAt: number | null;
}

const AGENT_SESSIONS_TABLE = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  session_address TEXT PRIMARY KEY CHECK (length(session_address) = 42),
  vault_address TEXT NOT NULL REFERENCES vaults(vault_address),
  runtime TEXT NOT NULL CHECK (runtime IN ('codex', 'claude')),
  custody TEXT NOT NULL CHECK (custody IN ('local_plugin', 'hosted')),
  keystore_ref TEXT,
  created_at INTEGER NOT NULL, revoked_at INTEGER,
  CHECK ((runtime = 'codex' AND custody = 'local_plugin') OR (runtime = 'claude' AND custody = 'hosted')));`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  tenant_id TEXT PRIMARY KEY,
  principal TEXT NOT NULL UNIQUE CHECK (length(principal) BETWEEN 3 AND 512 AND instr(principal, '|') > 1),
  owner_address TEXT UNIQUE CHECK (owner_address IS NULL OR length(owner_address) = 42),
  owner_proof_sig TEXT, owner_proof_msg TEXT,
  created_at INTEGER NOT NULL, disabled_at INTEGER);
CREATE TABLE IF NOT EXISTS owner_challenges (
  nonce TEXT PRIMARY KEY, principal TEXT NOT NULL, owner_address TEXT NOT NULL, message TEXT NOT NULL,
  expires_at INTEGER NOT NULL, consumed_at INTEGER);
CREATE INDEX IF NOT EXISTS owner_challenges_outstanding ON owner_challenges(principal, consumed_at, expires_at);
CREATE INDEX IF NOT EXISTS owner_challenges_expiry ON owner_challenges(expires_at);
CREATE INDEX IF NOT EXISTS owner_challenges_consumed ON owner_challenges(consumed_at) WHERE consumed_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS vaults (
  vault_address TEXT PRIMARY KEY CHECK (length(vault_address) = 42),
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id),
  deploy_tx TEXT NOT NULL UNIQUE, deploy_block INTEGER NOT NULL,
  runtime_verified_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS vaults_one_per_tenant ON vaults(tenant_id);
${AGENT_SESSIONS_TABLE("agent_sessions")}
CREATE UNIQUE INDEX IF NOT EXISTS agent_sessions_one_active
  ON agent_sessions(vault_address, runtime) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS hosted_session_keys (
  session_address TEXT PRIMARY KEY CHECK (length(session_address) = 42),
  vault_address TEXT NOT NULL REFERENCES vaults(vault_address),
  chain_id INTEGER NOT NULL,
  kek_id TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  registered_at INTEGER,
  destroyed_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS hosted_session_keys_one_pending
  ON hosted_session_keys(vault_address) WHERE registered_at IS NULL AND destroyed_at IS NULL;`;

const now = () => Math.floor(Date.now() / 1000);
const addr = (a: string) => getAddress(a);

export class TenantRegistry {
  readonly db: DatabaseSync;

  constructor(path: string, o: { readOnly?: boolean } = {}) {
    if (o.readOnly) {
      if (!existsSync(path)) throw new RegistryError("registry_unavailable", "tenant registry not found");
      if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`))
        throw new RegistryError("registry_unavailable", "WAL sidecar next to the tenant registry");
      this.db = new DatabaseSync(path, { readOnly: true });
      const m = (this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
      if (m.toLowerCase() !== "delete") throw new RegistryError("registry_unavailable", `journal_mode=${m}`);
      this.db.exec("PRAGMA busy_timeout=2000");
      return;
    }
    const fresh = !existsSync(path);
    this.db = new DatabaseSync(path);
    const m = (this.db.prepare("PRAGMA journal_mode=DELETE").get() as { journal_mode: string }).journal_mode;
    if (m.toLowerCase() !== "delete") throw new Error("tenant registry requires journal_mode=DELETE");
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; ${SCHEMA}`);
    const vcols = (this.db.prepare("PRAGMA table_info(vaults)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    if (!vcols.includes("deploy_block_hash"))
      this.db.exec("ALTER TABLE vaults ADD COLUMN deploy_block_hash TEXT");
    if (!vcols.includes("suspended_at")) this.db.exec("ALTER TABLE vaults ADD COLUMN suspended_at INTEGER");
    if (!vcols.includes("suspended_reason"))
      this.db.exec("ALTER TABLE vaults ADD COLUMN suspended_reason TEXT");
    this.migrateAgentSessions();
    if (fresh) chmodSync(path, 0o640);
  }

  /**
   * Registries created before hosted sessions allowed only runtime 'codex' / custody 'local_plugin'.
   * SQLite cannot alter a CHECK constraint, so the table is rebuilt once, inside one transaction, keeping
   * every row and the one-active-per-(vault, runtime) index.
   */
  private migrateAgentSessions(): void {
    const row = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_sessions'")
      .get() as { sql: string } | undefined;
    if (!row || row.sql.includes("'claude'")) return;
    this.tx(() => {
      this.db.exec(`${AGENT_SESSIONS_TABLE("agent_sessions_v2")}
        INSERT INTO agent_sessions_v2 (session_address, vault_address, runtime, custody, keystore_ref, created_at, revoked_at)
          SELECT session_address, vault_address, runtime, custody, keystore_ref, created_at, revoked_at FROM agent_sessions;
        DROP TABLE agent_sessions;
        ALTER TABLE agent_sessions_v2 RENAME TO agent_sessions;
        CREATE UNIQUE INDEX IF NOT EXISTS agent_sessions_one_active
          ON agent_sessions(vault_address, runtime) WHERE revoked_at IS NULL;`);
    });
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    try {
      return atomic(this.db, fn);
    } catch (e) {
      throw uniqueConflict(e) ?? e;
    }
  }

  // ------------------------------------------------------------------ tenants
  /** Find or create the tenant for a VERIFIED principal (`iss|sub`). Never accepts a client tenant id. */
  ensureTenant(principal: string): Tenant {
    if (!/^[^|]+\|.+$/.test(principal) || principal.length > 512)
      throw new RegistryError("invalid_principal");
    return this.tx(() => {
      const existing = this.tenantByPrincipal(principal);
      if (existing) return existing;
      const id = `tn_${crypto.randomUUID().replaceAll("-", "")}`;
      this.db
        .prepare("INSERT INTO tenants (tenant_id, principal, created_at) VALUES (?, ?, ?)")
        .run(id, principal, now());
      return this.tenantByPrincipal(principal) as Tenant;
    });
  }

  tenantByPrincipal(principal: string): Tenant | undefined {
    const r = this.db.prepare("SELECT * FROM tenants WHERE principal = ?").get(principal) as
      | Record<string, unknown>
      | undefined;
    return r && toTenant(r);
  }

  /** Active tenant for a principal or a typed error (unknown or disabled). */
  activeTenant(principal: string): Tenant {
    const t = this.tenantByPrincipal(principal);
    if (!t) throw new RegistryError("tenant_not_found");
    if (t.disabledAt !== null) throw new RegistryError("tenant_disabled");
    return t;
  }

  // ------------------------------------------------------------------ Owner proof (SIWE, one-time)
  /**
   * Issues a one-time challenge. At most `maxOutstanding` unconsumed, unexpired challenges may exist per
   * principal (default 3); beyond that the caller gets too_many_challenges. Each call first runs a bounded
   * purge of consumed and expired challenges (any principal: those can never be used again), so the table
   * stays bounded under repeated requests. Valid challenges of other principals are never touched.
   */
  createOwnerChallenge(
    principal: string,
    ownerAddress: string,
    cfg: SiweConfig,
    opts: { maxOutstanding?: number; at?: number; purgeBatch?: number } = {},
  ): { nonce: string; message: string } {
    if (!isAddress(ownerAddress)) throw new RegistryError("invalid_address");
    const t = this.activeTenant(principal);
    if (t.ownerAddress && getAddress(ownerAddress) !== t.ownerAddress)
      throw new RegistryError("owner_already_set", "this account already has a proven Owner wallet");
    const issued = opts.at ?? now();
    const ttl = cfg.ttlSec ?? 300;
    const nonce = newNonce();
    const message = buildSiweMessage({
      domain: cfg.domain,
      address: addr(ownerAddress),
      statement: SIWE_STATEMENT,
      uri: cfg.uri,
      version: "1",
      chainId: cfg.chainId,
      nonce,
      issuedAt: new Date(issued * 1000).toISOString(),
      expirationTime: new Date((issued + ttl) * 1000).toISOString(),
      requestId: principalBinding(principal),
    });
    const max = opts.maxOutstanding ?? 3;
    this.tx(() => {
      this.purgeChallenges(issued, opts.purgeBatch ?? 200);
      const { n } = this.db
        .prepare(
          `SELECT count(*) AS n FROM owner_challenges
           WHERE principal = ? AND consumed_at IS NULL AND expires_at >= ?`,
        )
        .get(principal, issued) as { n: number };
      if (Number(n) >= max) throw new RegistryError("too_many_challenges");
      this.db
        .prepare(
          "INSERT INTO owner_challenges (nonce, principal, owner_address, message, expires_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(nonce, principal, addr(ownerAddress), message, issued + ttl);
    });
    return { nonce, message };
  }

  /**
   * Deletes at most `limit` challenges that can never be used again: consumed ones (replay of a deleted
   * nonce is refused as challenge_not_found) and expired ones. Returns the number deleted.
   */
  purgeChallenges(at = now(), limit = 200): number {
    const r = this.db
      .prepare(
        `DELETE FROM owner_challenges WHERE rowid IN (
           SELECT rowid FROM owner_challenges WHERE consumed_at IS NOT NULL OR expires_at < ? LIMIT ?)`,
      )
      .run(at, limit);
    return Number(r.changes);
  }

  challengeCount(): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM owner_challenges").get() as { n: number }).n);
  }

  /**
   * Verifies and CONSUMES a challenge: it must belong to this principal, be unexpired and unused, carry the
   * configured domain/URI/chain and this principal's binding, and the signature must recover to the
   * challenged address. Consumption and Owner registration happen in one transaction.
   */
  async proveOwner(
    principal: string,
    nonce: string,
    signature: string,
    cfg: SiweConfig,
    at = now(),
  ): Promise<Tenant> {
    if (!/^[0-9a-f]{32}$/.test(nonce)) throw new RegistryError("invalid_nonce");
    if (!isHex(signature) || signature.length !== 132) throw new RegistryError("invalid_signature");
    const c = this.db.prepare("SELECT * FROM owner_challenges WHERE nonce = ?").get(nonce) as
      | {
          principal: string;
          owner_address: string;
          message: string;
          expires_at: number;
          consumed_at: number | null;
        }
      | undefined;
    if (!c || c.principal !== principal) throw new RegistryError("challenge_not_found");
    if (c.consumed_at !== null) throw new RegistryError("challenge_used");
    if (at > c.expires_at) throw new RegistryError("challenge_expired");
    const f = parseSiweMessage(c.message);
    if (
      f.domain !== cfg.domain ||
      f.uri !== cfg.uri ||
      f.chainId !== cfg.chainId ||
      f.nonce !== nonce ||
      f.requestId !== principalBinding(principal) ||
      f.address !== addr(c.owner_address) ||
      Date.parse(f.expirationTime) / 1000 !== c.expires_at
    )
      throw new RegistryError("challenge_mismatch");
    let recovered: Address;
    try {
      recovered = await recoverMessageAddress({ message: c.message, signature: signature as Hex });
    } catch {
      throw new RegistryError("invalid_signature");
    }
    if (recovered !== addr(c.owner_address)) throw new RegistryError("signature_mismatch");
    return this.tx(() => {
      const used = this.db
        .prepare("UPDATE owner_challenges SET consumed_at = ? WHERE nonce = ? AND consumed_at IS NULL")
        .run(at, nonce);
      if (Number(used.changes) !== 1) throw new RegistryError("challenge_used");
      const t = this.activeTenant(principal);
      if (t.ownerAddress && t.ownerAddress !== recovered) throw new RegistryError("owner_already_set");
      const clash = this.db.prepare("SELECT principal FROM tenants WHERE owner_address = ?").get(recovered) as
        | { principal: string }
        | undefined;
      if (clash && clash.principal !== principal)
        throw new RegistryError("owner_in_use", "this wallet is the Owner of another account");
      this.db
        .prepare(
          "UPDATE tenants SET owner_address = ?, owner_proof_sig = ?, owner_proof_msg = ? WHERE tenant_id = ?",
        )
        .run(recovered, signature, c.message, t.tenantId);
      return this.activeTenant(principal);
    });
  }

  // ------------------------------------------------------------------ vaults
  /** Records a vault whose deployment receipt and runtime were already verified (see vault-verify.ts). */
  registerVault(
    principal: string,
    v: { vaultAddress: Address; deployTx: Hex; deployBlock: bigint; deployBlockHash: Hex; owner: Address },
  ): VaultRecord {
    return this.tx(() => {
      const t = this.activeTenant(principal);
      if (!t.ownerAddress) throw new RegistryError("owner_not_proven");
      if (getAddress(v.owner) !== t.ownerAddress) throw new RegistryError("deployer_not_owner");
      if (this.vaultForTenant(t.tenantId)) throw new RegistryError("vault_already_registered");
      this.db
        .prepare(
          "INSERT INTO vaults (vault_address, tenant_id, deploy_tx, deploy_block, deploy_block_hash, runtime_verified_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          addr(v.vaultAddress),
          t.tenantId,
          v.deployTx.toLowerCase(),
          Number(v.deployBlock),
          v.deployBlockHash.toLowerCase(),
          now(),
        );
      return this.vaultForTenant(t.tenantId) as VaultRecord;
    });
  }

  /** T5: the same deployment transaction re-verified in a different final block (or a recorded hash backfilled). */
  updateDeployment(vault: Address, deployBlock: bigint, deployBlockHash: Hex): void {
    this.db
      .prepare(
        "UPDATE vaults SET deploy_block = ?, deploy_block_hash = ?, runtime_verified_at = ? WHERE vault_address = ?",
      )
      .run(Number(deployBlock), deployBlockHash.toLowerCase(), now(), addr(vault));
  }

  /** T5: fail closed — a suspended vault is neither served (/ops) nor quoted for (Provider reader). */
  suspendVault(vault: Address, reason: string): void {
    this.db
      .prepare(
        "UPDATE vaults SET suspended_at = COALESCE(suspended_at, ?), suspended_reason = ? WHERE vault_address = ?",
      )
      .run(now(), reason, addr(vault));
  }

  clearSuspension(vault: Address): void {
    this.db
      .prepare("UPDATE vaults SET suspended_at = NULL, suspended_reason = NULL WHERE vault_address = ?")
      .run(addr(vault));
  }

  vaultForTenant(tenantId: string): VaultRecord | undefined {
    const r = this.db.prepare("SELECT * FROM vaults WHERE tenant_id = ?").get(tenantId) as
      | Record<string, unknown>
      | undefined;
    return r && toVault(r);
  }

  /** The verified vault of an active tenant, or a typed error. */
  vaultForPrincipal(principal: string): VaultRecord {
    const t = this.activeTenant(principal);
    const v = this.vaultForTenant(t.tenantId);
    if (!v) throw new RegistryError("vault_not_registered");
    return v;
  }

  /** Registered, runtime-verified vault belonging to an ACTIVE tenant (Provider check). */
  registeredVault(vault: string): (VaultRecord & { ownerAddress: Address }) | undefined {
    if (!isAddress(vault)) return undefined;
    const r = this.db
      .prepare(
        `SELECT v.*, t.owner_address FROM vaults v JOIN tenants t ON t.tenant_id = v.tenant_id
         WHERE v.vault_address = ? AND t.disabled_at IS NULL AND v.suspended_at IS NULL`,
      )
      .get(addr(vault)) as Record<string, unknown> | undefined;
    return r ? { ...toVault(r), ownerAddress: addr(String(r.owner_address)) } : undefined;
  }

  /** Vaults of active tenants. Suspended vaults (T5) are included only when asked (re-verification). */
  allVaults(o: { includeSuspended?: boolean } = {}): Array<VaultRecord & { ownerAddress: Address }> {
    return (
      this.db
        .prepare(
          `SELECT v.*, t.owner_address FROM vaults v JOIN tenants t ON t.tenant_id = v.tenant_id
           WHERE t.disabled_at IS NULL ${o.includeSuspended ? "" : "AND v.suspended_at IS NULL"}
           ORDER BY v.deploy_block`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({ ...toVault(r), ownerAddress: addr(String(r.owner_address)) }));
  }

  // ------------------------------------------------------------------ agent sessions
  /**
   * Records an agent session already created on chain by the Owner's own wallet (the caller verifies it).
   * Default: the Codex local-plugin session. `runtime: "claude"` registers the hosted Claude session; it
   * requires this vault's pending hosted key for exactly that address, which becomes registered in the same
   * transaction. One active session per (vault, runtime): Codex and Claude sessions are independent.
   */
  registerSession(
    principal: string,
    sessionAddress: Address,
    runtime: SessionRuntime = "codex",
  ): AgentSession {
    const custody = SESSION_KINDS[runtime];
    if (!custody) throw new RegistryError("invalid_runtime");
    return this.tx(() => {
      const t = this.activeTenant(principal);
      const v = this.vaultForTenant(t.tenantId);
      if (!v) throw new RegistryError("vault_not_registered");
      const s = addr(sessionAddress);
      if (s === t.ownerAddress) throw new RegistryError("session_is_owner");
      if (s === v.vaultAddress) throw new RegistryError("invalid_session");
      const prior = this.db
        .prepare("SELECT vault_address, revoked_at FROM agent_sessions WHERE session_address = ?")
        .get(s) as { vault_address: string; revoked_at: number | null } | undefined;
      if (prior) throw new RegistryError("session_already_registered");
      if (custody === "hosted") {
        const k = this.db
          .prepare(
            "UPDATE hosted_session_keys SET registered_at = ? WHERE session_address = ? AND vault_address = ? AND registered_at IS NULL AND destroyed_at IS NULL",
          )
          .run(now(), s, v.vaultAddress);
        if (Number(k.changes) !== 1) throw new RegistryError("hosted_key_not_prepared");
      } else if (this.db.prepare("SELECT 1 FROM hosted_session_keys WHERE session_address = ?").get(s)) {
        // a hosted key's address can never be registered as a local-plugin session
        throw new RegistryError("session_already_registered");
      }
      this.db
        .prepare(
          "INSERT INTO agent_sessions (session_address, vault_address, runtime, custody, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(s, v.vaultAddress, runtime, custody, now());
      return this.session(s) as AgentSession;
    });
  }

  /**
   * Stores a freshly generated hosted session key, sealed, as this tenant's pending Claude key. Any earlier
   * pending (never registered) key of the vault is destroyed. Refused while a Claude session is active.
   */
  putPendingHostedKey(principal: string, k: SealedHostedKey): void {
    this.tx(() => {
      const t = this.activeTenant(principal);
      const v = this.vaultForTenant(t.tenantId);
      if (!v) throw new RegistryError("vault_not_registered");
      if (addr(k.vaultAddress) !== v.vaultAddress) throw new RegistryError("vault_mismatch");
      const s = addr(k.sessionAddress);
      if (s === t.ownerAddress || s === v.vaultAddress) throw new RegistryError("invalid_session");
      if (this.activeSessionForRuntime(v.vaultAddress, "claude"))
        throw new RegistryError("active_session_exists");
      this.db
        .prepare(
          "UPDATE hosted_session_keys SET ciphertext = '', iv = '', destroyed_at = ? WHERE vault_address = ? AND registered_at IS NULL AND destroyed_at IS NULL",
        )
        .run(now(), v.vaultAddress);
      this.db
        .prepare(
          "INSERT INTO hosted_session_keys (session_address, vault_address, chain_id, kek_id, iv, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(s, v.vaultAddress, k.chainId, k.kekId, k.iv, k.ciphertext, now());
    });
  }

  /** The vault's pending (prepared, not yet registered) hosted key, if any: address and chain only. */
  pendingHostedKey(vault: Address): { sessionAddress: Address; chainId: number } | undefined {
    const r = this.db
      .prepare(
        "SELECT session_address, chain_id FROM hosted_session_keys WHERE vault_address = ? AND registered_at IS NULL AND destroyed_at IS NULL",
      )
      .get(addr(vault)) as { session_address: string; chain_id: number } | undefined;
    return r ? { sessionAddress: getAddress(r.session_address), chainId: Number(r.chain_id) } : undefined;
  }

  /** Deletes the tenant's pending (never activated) hosted key. Returns its address, or undefined if none. */
  discardPendingHostedKey(principal: string): Address | undefined {
    return this.tx(() => {
      const v = this.vaultForPrincipal(principal);
      const p = this.pendingHostedKey(v.vaultAddress);
      if (!p) return undefined;
      this.db
        .prepare(
          "UPDATE hosted_session_keys SET ciphertext = '', iv = '', destroyed_at = ? WHERE session_address = ? AND registered_at IS NULL AND destroyed_at IS NULL",
        )
        .run(now(), p.sessionAddress);
      return p.sessionAddress;
    });
  }

  /**
   * The sealed key of an ACTIVE hosted session of exactly this vault; undefined for any other session
   * (another vault's, a revoked one, a Codex one, a destroyed key).
   */
  hostedKeyFor(vault: Address, session: Address): SealedHostedKey | undefined {
    const s = this.activeSessionOfVault(vault, session);
    if (s?.custody !== "hosted") return undefined;
    const r = this.db
      .prepare(
        "SELECT * FROM hosted_session_keys WHERE session_address = ? AND vault_address = ? AND registered_at IS NOT NULL AND destroyed_at IS NULL",
      )
      .get(s.sessionAddress, s.vaultAddress) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      sessionAddress: getAddress(String(r.session_address)),
      vaultAddress: getAddress(String(r.vault_address)),
      chainId: Number(r.chain_id),
      kekId: String(r.kek_id),
      iv: String(r.iv),
      ciphertext: String(r.ciphertext),
    };
  }

  /** The vault's active session of one runtime (at most one, by the unique index). */
  activeSessionForRuntime(vault: Address, runtime: SessionRuntime): AgentSession | undefined {
    const r = this.db
      .prepare("SELECT * FROM agent_sessions WHERE vault_address = ? AND runtime = ? AND revoked_at IS NULL")
      .get(addr(vault), runtime) as Record<string, unknown> | undefined;
    return r && toSession(r);
  }

  /**
   * Records an on-chain revocation. For a hosted session the sealed key is deleted in the same transaction;
   * `hostedKey` reports that separately: "deleted" (by this call), "already_deleted", or "none" (Codex).
   */
  revokeSession(
    principal: string,
    sessionAddress: Address,
  ): AgentSession & { hostedKey: "deleted" | "already_deleted" | "none" } {
    return this.tx(() => {
      const v = this.vaultForPrincipal(principal);
      const s = this.session(sessionAddress);
      if (!s || s.vaultAddress !== v.vaultAddress) throw new RegistryError("session_not_found");
      this.db
        .prepare("UPDATE agent_sessions SET revoked_at = ? WHERE session_address = ? AND revoked_at IS NULL")
        .run(now(), s.sessionAddress);
      // a revoked hosted session's key is destroyed in the same transaction; it can never sign again
      const k = this.db
        .prepare(
          "UPDATE hosted_session_keys SET ciphertext = '', iv = '', destroyed_at = ? WHERE session_address = ? AND destroyed_at IS NULL",
        )
        .run(now(), s.sessionAddress);
      const exists = this.db
        .prepare("SELECT 1 FROM hosted_session_keys WHERE session_address = ?")
        .get(s.sessionAddress);
      const hostedKey = Number(k.changes) === 1 ? "deleted" : exists ? "already_deleted" : "none";
      return { ...(this.session(s.sessionAddress) as AgentSession), hostedKey };
    });
  }

  session(sessionAddress: string): AgentSession | undefined {
    if (!isAddress(sessionAddress)) return undefined;
    const r = this.db
      .prepare("SELECT * FROM agent_sessions WHERE session_address = ?")
      .get(addr(sessionAddress)) as Record<string, unknown> | undefined;
    return r && toSession(r);
  }

  sessionsForVault(vault: Address): AgentSession[] {
    return (
      this.db
        .prepare("SELECT * FROM agent_sessions WHERE vault_address = ? ORDER BY created_at")
        .all(addr(vault)) as Array<Record<string, unknown>>
    ).map(toSession);
  }

  /** Active (unrevoked) registered session of exactly this vault (Provider check). */
  activeSessionOfVault(vault: string, session: string): AgentSession | undefined {
    const s = this.session(session);
    if (!s || s.revokedAt !== null || !isAddress(vault) || s.vaultAddress !== addr(vault)) return undefined;
    return s;
  }
}

/**
 * T2: a UNIQUE/PRIMARY KEY violation (e.g. two concurrent registrations racing past the in-transaction
 * checks) becomes a typed 409 with a stable code instead of an internal error. Constraint -> code:
 */
const UNIQUE_CODES: Record<string, string> = {
  "tenants.principal": "tenant_conflict",
  "tenants.owner_address": "owner_in_use",
  "vaults.vault_address": "vault_already_registered",
  "vaults.tenant_id": "vault_already_registered",
  "vaults.deploy_tx": "deploy_tx_already_registered",
  "agent_sessions.session_address": "session_already_registered",
  "agent_sessions.vault_address, agent_sessions.runtime": "active_session_exists",
  "hosted_session_keys.session_address": "session_already_registered",
  "hosted_session_keys.vault_address": "hosted_key_conflict",
  "owner_challenges.nonce": "challenge_conflict",
};
export function uniqueConflict(e: unknown): RegistryError | undefined {
  const x = e as { errcode?: number; message?: string };
  // SQLITE_CONSTRAINT_UNIQUE (2067) / SQLITE_CONSTRAINT_PRIMARYKEY (1555)
  if (x?.errcode !== 2067 && x?.errcode !== 1555) return undefined;
  const cols = /constraint failed: (.+)$/.exec(String(x.message ?? ""))?.[1]?.trim() ?? "";
  return new RegistryError(UNIQUE_CODES[cols] ?? "conflict", `unique constraint: ${cols}`);
}

function toTenant(r: Record<string, unknown>): Tenant {
  return {
    tenantId: String(r.tenant_id),
    principal: String(r.principal),
    ownerAddress: r.owner_address ? getAddress(String(r.owner_address)) : null,
    createdAt: Number(r.created_at),
    disabledAt: r.disabled_at === null || r.disabled_at === undefined ? null : Number(r.disabled_at),
  };
}
function toVault(r: Record<string, unknown>): VaultRecord {
  return {
    vaultAddress: getAddress(String(r.vault_address)),
    tenantId: String(r.tenant_id),
    deployTx: String(r.deploy_tx) as Hex,
    deployBlock: BigInt(r.deploy_block as number),
    deployBlockHash: r.deploy_block_hash ? (String(r.deploy_block_hash) as Hex) : null,
    runtimeVerifiedAt: Number(r.runtime_verified_at),
    suspendedAt: r.suspended_at === null || r.suspended_at === undefined ? null : Number(r.suspended_at),
    suspendedReason: r.suspended_reason ? String(r.suspended_reason) : null,
  };
}
function toSession(r: Record<string, unknown>): AgentSession {
  return {
    sessionAddress: getAddress(String(r.session_address)),
    vaultAddress: getAddress(String(r.vault_address)),
    runtime: String(r.runtime) === "claude" ? "claude" : "codex",
    custody: String(r.custody) === "hosted" ? "hosted" : "local_plugin",
    keystoreRef: r.keystore_ref ? String(r.keystore_ref) : null,
    createdAt: Number(r.created_at),
    revokedAt: r.revoked_at === null || r.revoked_at === undefined ? null : Number(r.revoked_at),
  };
}
