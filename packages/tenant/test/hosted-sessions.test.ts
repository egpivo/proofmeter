/** Option B: independent Codex + hosted Claude sessions in the registry, and the hosted key store. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Address, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostedKeyError, HostedKeyStore, parseKek } from "../src/hosted-keys.js";
import { TenantRegistry } from "../src/registry.js";

const rnd = () => privateKeyToAccount(generatePrivateKey()).address;
const kekBytes = () => crypto.getRandomValues(new Uint8Array(32));
const kekB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

let dir: string;
let reg: TenantRegistry;
let keys: HostedKeyStore;
const A = { p: "https://issuer/|alice", owner: rnd(), vault: rnd(), tenant: "t-alice" };
const B = { p: "https://issuer/|bob", owner: rnd(), vault: rnd(), tenant: "t-bob" };

/** Test fixture: a tenant with a proven Owner and a verified vault (on-chain verification is covered elsewhere). */
function seed(r: TenantRegistry, t: typeof A) {
  r.db
    .prepare("INSERT INTO tenants (tenant_id, principal, owner_address, created_at) VALUES (?, ?, ?, 1)")
    .run(t.tenant, t.p, getAddress(t.owner));
  r.db
    .prepare(
      "INSERT INTO vaults (vault_address, tenant_id, deploy_tx, deploy_block, runtime_verified_at) VALUES (?, ?, ?, 1, 1)",
    )
    .run(getAddress(t.vault), t.tenant, `0x${t.tenant.padEnd(64, "0")}`);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pm-hosted-"));
  reg = new TenantRegistry(join(dir, "tenants.sqlite"));
  seed(reg, A);
  seed(reg, B);
  keys = await HostedKeyStore.create(kekBytes(), "k1");
});
afterEach(() => {
  reg.close();
  rmSync(dir, { recursive: true, force: true });
});
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "ok";
};

describe("registry: independent Codex and Claude sessions on one vault", () => {
  it("keeps one Codex (local_plugin) and one Claude (hosted) session active side by side", async () => {
    const codex = reg.registerSession(A.p, rnd());
    const sealed = await keys.generate(A.vault as Address, 44005);
    reg.putPendingHostedKey(A.p, sealed);
    const claude = reg.registerSession(A.p, sealed.sessionAddress, "claude");
    expect([codex.runtime, codex.custody]).toEqual(["codex", "local_plugin"]);
    expect([claude.runtime, claude.custody]).toEqual(["claude", "hosted"]);
    expect(reg.activeSessionForRuntime(getAddress(A.vault), "codex")?.sessionAddress).toBe(
      codex.sessionAddress,
    );
    expect(reg.activeSessionForRuntime(getAddress(A.vault), "claude")?.sessionAddress).toBe(
      claude.sessionAddress,
    );
    // still one active per (vault, runtime)
    expect(code(() => reg.registerSession(A.p, rnd()))).toBe("active_session_exists");
  });

  it("a Claude session requires this vault's prepared hosted key for exactly that address", async () => {
    expect(code(() => reg.registerSession(A.p, rnd(), "claude"))).toBe("hosted_key_not_prepared");
    const sealedB = await keys.generate(B.vault as Address, 44005);
    reg.putPendingHostedKey(B.p, sealedB);
    // Alice cannot register Bob's prepared hosted key (cross-tenant)
    expect(code(() => reg.registerSession(A.p, sealedB.sessionAddress, "claude"))).toBe(
      "hosted_key_not_prepared",
    );
    // and a key prepared for another vault is refused at prepare time
    const sealedForB = await keys.generate(B.vault as Address, 44005);
    expect(code(() => reg.putPendingHostedKey(A.p, sealedForB))).toBe("vault_mismatch");
    // a hosted key's address can never become a Codex (local plugin) session
    expect(code(() => reg.registerSession(B.p, sealedB.sessionAddress))).toBe("session_already_registered");
  });

  it("hostedKeyFor returns a key only for the active hosted session of exactly that vault", async () => {
    const codex = reg.registerSession(A.p, rnd());
    const s = await keys.generate(A.vault as Address, 44005);
    reg.putPendingHostedKey(A.p, s);
    expect(reg.hostedKeyFor(getAddress(A.vault), s.sessionAddress)).toBeUndefined(); // pending only
    reg.registerSession(A.p, s.sessionAddress, "claude");
    expect(reg.hostedKeyFor(getAddress(A.vault), s.sessionAddress)?.ciphertext).toBe(s.ciphertext);
    expect(reg.hostedKeyFor(getAddress(B.vault), s.sessionAddress)).toBeUndefined(); // cross-tenant
    expect(reg.hostedKeyFor(getAddress(A.vault), codex.sessionAddress)).toBeUndefined(); // Codex: no hosted key
  });

  it("revoking the Claude session destroys its key in the same transaction; Codex is unaffected", async () => {
    const codex = reg.registerSession(A.p, rnd());
    const s = await keys.generate(A.vault as Address, 44005);
    reg.putPendingHostedKey(A.p, s);
    reg.registerSession(A.p, s.sessionAddress, "claude");
    reg.revokeSession(A.p, s.sessionAddress);
    expect(reg.hostedKeyFor(getAddress(A.vault), s.sessionAddress)).toBeUndefined();
    const row = reg.db
      .prepare("SELECT ciphertext, destroyed_at FROM hosted_session_keys WHERE session_address = ?")
      .get(s.sessionAddress) as { ciphertext: string; destroyed_at: number | null };
    expect(row.ciphertext).toBe("");
    expect(row.destroyed_at).not.toBeNull();
    expect(reg.activeSessionForRuntime(getAddress(A.vault), "codex")?.sessionAddress).toBe(
      codex.sessionAddress,
    );
    // Bob cannot revoke Alice's session
    expect(code(() => reg.revokeSession(B.p, codex.sessionAddress))).toBe("session_not_found");
  });

  it("a new prepare never replaces a pending key; only an explicit discard does; refused while Claude is active", async () => {
    const s1 = await keys.generate(A.vault as Address, 44005);
    reg.putPendingHostedKey(A.p, s1);
    const s2 = await keys.generate(A.vault as Address, 44005);
    expect(code(() => reg.putPendingHostedKey(A.p, s2))).toBe("hosted_key_pending");
    expect(reg.pendingHostedKey(getAddress(A.vault))?.sessionAddress).toBe(s1.sessionAddress);
    expect(reg.discardPendingHostedKey(A.p)).toBe(s1.sessionAddress);
    reg.putPendingHostedKey(A.p, s2);
    expect(code(() => reg.registerSession(A.p, s1.sessionAddress, "claude"))).toBe("hosted_key_not_prepared");
    reg.registerSession(A.p, s2.sessionAddress, "claude");
    const s3 = await keys.generate(A.vault as Address, 44005);
    expect(code(() => reg.putPendingHostedKey(A.p, s3))).toBe("active_session_exists");
  });

  it("the schema refuses any other runtime/custody pairing", () => {
    const ins = (rt: string, cu: string) =>
      code(() =>
        reg.db
          .prepare(
            "INSERT INTO agent_sessions (session_address, vault_address, runtime, custody, created_at) VALUES (?, ?, ?, ?, 1)",
          )
          .run(rnd(), getAddress(A.vault), rt, cu),
      );
    expect(ins("codex", "hosted")).not.toBe("ok");
    expect(ins("claude", "local_plugin")).not.toBe("ok");
    expect(ins("other", "hosted")).not.toBe("ok");
  });
});

describe("registry migration", () => {
  it("rebuilds a pre-Option-B agent_sessions table keeping every row and the unique index", () => {
    const p = join(dir, "old.sqlite");
    const db = new DatabaseSync(p);
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE tenants (tenant_id TEXT PRIMARY KEY, principal TEXT NOT NULL UNIQUE, owner_address TEXT UNIQUE, owner_proof_sig TEXT, owner_proof_msg TEXT, created_at INTEGER NOT NULL, disabled_at INTEGER);
      CREATE TABLE vaults (vault_address TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id), deploy_tx TEXT NOT NULL UNIQUE, deploy_block INTEGER NOT NULL, runtime_verified_at INTEGER NOT NULL);
      CREATE TABLE agent_sessions (
        session_address TEXT PRIMARY KEY CHECK (length(session_address) = 42),
        vault_address TEXT NOT NULL REFERENCES vaults(vault_address),
        runtime TEXT NOT NULL CHECK (runtime IN ('codex')),
        custody TEXT NOT NULL CHECK (custody IN ('local_plugin')),
        keystore_ref TEXT, created_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE UNIQUE INDEX agent_sessions_one_active ON agent_sessions(vault_address, runtime) WHERE revoked_at IS NULL;`);
    db.prepare(
      "INSERT INTO tenants (tenant_id, principal, owner_address, created_at) VALUES ('t', ?, ?, 1)",
    ).run(A.p, getAddress(A.owner));
    db.prepare(
      "INSERT INTO vaults (vault_address, tenant_id, deploy_tx, deploy_block, runtime_verified_at) VALUES (?, 't', '0x1', 1, 1)",
    ).run(getAddress(A.vault));
    const old = getAddress(rnd());
    db.prepare(
      "INSERT INTO agent_sessions (session_address, vault_address, runtime, custody, created_at) VALUES (?, ?, 'codex', 'local_plugin', 5)",
    ).run(old, getAddress(A.vault));
    db.close();
    const r = new TenantRegistry(p);
    try {
      expect(r.activeSessionForRuntime(getAddress(A.vault), "codex")?.sessionAddress).toBe(old);
      expect(code(() => r.registerSession(A.p, rnd()))).toBe("active_session_exists");
      const sql = (
        r.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_sessions'").get() as { sql: string }
      ).sql;
      expect(sql).toContain("'claude'");
    } finally {
      r.close();
    }
    // idempotent on reopen
    new TenantRegistry(p).close();
  });
});

describe("hosted key store (AES-256-GCM, AAD-bound)", () => {
  it("round-trips only for the exact (chain, vault, session) and KEK", async () => {
    const vault = rnd();
    const s = await keys.generate(vault, 44005);
    expect(JSON.stringify(s)).not.toMatch(/[0-9a-f]{64}/i); // no plaintext key in the sealed form
    const pk = await keys.open(s, { chainId: 44005, vault, session: s.sessionAddress });
    expect(privateKeyToAccount(pk).address).toBe(s.sessionAddress);
    const err = async (p: Promise<unknown>) =>
      (await p.then(() => "ok").catch((e: HostedKeyError) => e.code)) as string;
    expect(await err(keys.open(s, { chainId: 31337, vault, session: s.sessionAddress }))).toBe(
      "binding_mismatch",
    );
    expect(await err(keys.open(s, { chainId: 44005, vault: rnd(), session: s.sessionAddress }))).toBe(
      "binding_mismatch",
    );
    // a sealed key moved to another binding (row tampering) fails authentication
    const moved = { ...s, vaultAddress: getAddress(rnd()) };
    expect(
      await err(keys.open(moved, { chainId: 44005, vault: moved.vaultAddress, session: s.sessionAddress })),
    ).toBe("decrypt_failed");
    const flipped = {
      ...s,
      ciphertext: btoa(
        String.fromCharCode(
          ...atob(s.ciphertext)
            .split("")
            .map((c, i) => (i === 0 ? c.charCodeAt(0) ^ 1 : c.charCodeAt(0))),
        ),
      ),
    };
    expect(await err(keys.open(flipped, { chainId: 44005, vault, session: s.sessionAddress }))).toBe(
      "decrypt_failed",
    );
    const other = await HostedKeyStore.create(kekBytes(), "k1");
    expect(await err(other.open(s, { chainId: 44005, vault, session: s.sessionAddress }))).toBe(
      "decrypt_failed",
    );
    const k2 = await HostedKeyStore.create(kekBytes(), "k2");
    expect(await err(k2.open(s, { chainId: 44005, vault, session: s.sessionAddress }))).toBe("kek_mismatch");
  });

  it("parses the KEK strictly", () => {
    expect(parseKek(kekB64(kekBytes())).length).toBe(32);
    for (const bad of [undefined, "", "not base64!", kekB64(new Uint8Array(16))])
      expect(() => parseKek(bad)).toThrow(HostedKeyError);
  });
});
