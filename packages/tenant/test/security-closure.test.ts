// Security closure (no chain): T4 auth availability, T2 unique conflicts, F1 file modes, T5 finality,
// deployment re-verification and the fail-closed deployment guard (stub RPC, deterministic).
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NetworkConfig } from "@proofmeter/shared";
import { assertPrivateDbFiles, InsecureFileError, isPrivateMode } from "@proofmeter/shared/node";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, errors, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { type Address, getAddress, type Hex, keccak256, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTenantApi } from "../src/api.js";
import { AuthError, verifyAccessToken } from "../src/auth.js";
import { DeploymentGuard } from "../src/deployments.js";
import { VaultIndexers } from "../src/indexers.js";
import { RegistryError, TenantRegistry, uniqueConflict } from "../src/registry.js";
import type { SiweConfig } from "../src/siwe.js";
import {
  type ExpectationFor,
  finalBlock,
  isUnsupportedBlockTagError,
  reverifyDeployment,
  verifyVaultDeployment,
} from "../src/vault-verify.js";

const ISS = "https://tenant.auth0.test/";
const AUD = "https://api.proofmeter.test";
const SIWE: SiweConfig = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 44005 };
const P = (u: string) => `${ISS}|auth0|${u}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-closure-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

let priv: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let goodJwks: JWTVerifyGetKey;
beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  priv = kp.privateKey;
  goodJwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" }] });
});
const token = (kid = "k1") =>
  new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuer(ISS)
    .setAudience(AUD)
    .setSubject("auth0|x")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(priv);
const status = async (header: string, jwks: JWTVerifyGetKey) => {
  try {
    await verifyAccessToken(header, { issuer: ISS, audience: AUD, jwks });
    return 200;
  } catch (e) {
    return e instanceof AuthError ? `${e.status} ${e.code}` : `thrown ${String(e)}`;
  }
};

// ---------------------------------------------------------------------------------------------------- T4
describe("T4 invalid token -> 401, identity-provider outage -> 503", () => {
  const failing =
    (e: unknown): JWTVerifyGetKey =>
    async () => {
      throw e;
    };
  it("a valid token verifies", async () => {
    expect(await status(`Bearer ${await token()}`, goodJwks)).toBe(200);
  });
  it("JWKS timeout, network failure, non-200 and malformed key set are 503 auth_unavailable", async () => {
    const t = `Bearer ${await token()}`;
    for (const e of [
      new errors.JWKSTimeout(),
      new TypeError("fetch failed"),
      new TypeError("network error"),
      new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response"),
      new errors.JWKSInvalid(),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    ])
      expect(await status(t, failing(e))).toBe("503 auth_unavailable");
  });
  it("token-caused failures stay 401: unknown kid, bad signature, wrong audience, malformed", async () => {
    expect(await status(`Bearer ${await token("nope")}`, goodJwks)).toBe("401 invalid_token");
    expect(await status(`Bearer ${await token()}`, failing(new errors.JWKSNoMatchingKey()))).toBe(
      "401 invalid_token",
    );
    const [h, p] = (await token()).split(".");
    expect(await status(`Bearer ${h}.${p}.${"A".repeat(342)}`, goodJwks)).toBe("401 invalid_token");
    const other = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISS)
      .setAudience("https://other")
      .setSubject("auth0|x")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(priv);
    expect(await status(`Bearer ${other}`, goodJwks)).toBe("401 invalid_token");
    expect(await status("Bearer not.a.jwt", goodJwks)).toBe("401 invalid_token");
    expect(await status("", goodJwks)).toBe("401 unauthorized");
  });
});

// ---------------------------------------------------------------------------------------------------- T2
async function provenTenant(reg: TenantRegistry, user: string) {
  const o = privateKeyToAccount(generatePrivateKey());
  reg.ensureTenant(P(user));
  const c = reg.createOwnerChallenge(P(user), o.address, SIWE);
  await reg.proveOwner(P(user), c.nonce, await o.signMessage({ message: c.message }), SIWE);
  return o.address;
}
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const code = (fn: () => unknown) => {
  try {
    fn();
    return "ok";
  } catch (e) {
    return e instanceof RegistryError ? e.code : `untyped: ${String(e)}`;
  }
};

describe("T2 unique-constraint violations are typed 409 conflicts", () => {
  it("uniqueConflict maps SQLite UNIQUE / PRIMARY KEY errors and ignores everything else", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE vaults (vault_address TEXT PRIMARY KEY, deploy_tx TEXT UNIQUE)");
    db.exec("INSERT INTO vaults VALUES ('a', 'x')");
    const err = (sql: string) => {
      try {
        db.exec(sql);
      } catch (e) {
        return e;
      }
    };
    expect(uniqueConflict(err("INSERT INTO vaults VALUES ('a', 'y')"))?.code).toBe(
      "vault_already_registered",
    );
    expect(uniqueConflict(err("INSERT INTO vaults VALUES ('b', 'x')"))?.code).toBe(
      "deploy_tx_already_registered",
    );
    expect(uniqueConflict(err("INSERT INTO nope VALUES (1)"))).toBeUndefined();
    expect(uniqueConflict(new Error("UNIQUE constraint failed: vaults.vault_address"))).toBeUndefined();
  });

  it("registry races past the in-transaction checks become 409 codes, not internal errors", async () => {
    const reg = new TenantRegistry(join(dir, "t.sqlite"));
    const ownerA = await provenTenant(reg, "a");
    const ownerB = await provenTenant(reg, "b");
    reg.registerVault(P("a"), {
      vaultAddress: A(1),
      deployTx: H(1),
      deployBlock: 5n,
      deployBlockHash: H(9),
      owner: ownerA,
    });
    // same vault address for another tenant -> PK; same deploy tx -> UNIQUE
    expect(
      code(() =>
        reg.registerVault(P("b"), {
          vaultAddress: A(1),
          deployTx: H(2),
          deployBlock: 5n,
          deployBlockHash: H(9),
          owner: ownerB,
        }),
      ),
    ).toBe("vault_already_registered");
    expect(
      code(() =>
        reg.registerVault(P("b"), {
          vaultAddress: A(2),
          deployTx: H(1),
          deployBlock: 5n,
          deployBlockHash: H(9),
          owner: ownerB,
        }),
      ),
    ).toBe("deploy_tx_already_registered");
    // a second ACTIVE session for the same vault -> partial unique index
    reg.registerSession(P("a"), A(100));
    expect(code(() => reg.registerSession(P("a"), A(101)))).toBe("active_session_exists");
    // the transaction rolled back: nothing half-written
    expect(reg.sessionsForVault(A(1)).map((s) => s.sessionAddress)).toEqual([A(100)]);
    reg.close();
  });

  it("the HTTP API answers 409 with the stable code", async () => {
    const reg = new TenantRegistry(join(dir, "t.sqlite"));
    const ownerA = await provenTenant(reg, "a");
    reg.registerVault(P("a"), {
      vaultAddress: A(1),
      deployTx: H(1),
      deployBlock: 5n,
      deployBlockHash: H(9),
      owner: ownerA,
    });
    reg.registerSession(P("a"), A(100));
    const client = {
      readContract: async ({ functionName }: { functionName: string }) =>
        functionName === "getSession" ? { generation: 1n, revoked: false, expiry: 4_000_000_000 } : true,
      getBlock: async () => ({ timestamp: 1_000n }),
    } as unknown as PublicClient;
    const app: FastifyInstance = buildTenantApi({
      registry: reg,
      auth: { issuer: ISS, audience: AUD, jwks: goodJwks },
      siwe: SIWE,
      cfg: { chainId: 44005 } as NetworkConfig,
      client,
      indexers: {} as VaultIndexers,
      expectationFor: (() => ({})) as unknown as ExpectationFor,
    });
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject("auth0|a")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(priv);
    const r = await app.inject({
      method: "POST",
      url: "/api/onboarding/session",
      headers: { authorization: `Bearer ${jwt}` },
      payload: { sessionAddress: A(101) },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "active_session_exists" });
    await app.close();
    reg.close();
  });
});

// ---------------------------------------------------------------------------------------------------- F1
describe("F1 database file permissions", () => {
  it("private modes pass; anything readable by others or group-writable is refused", () => {
    expect(isPrivateMode(0o100640)).toBe(true);
    expect(isPrivateMode(0o100600)).toBe(true);
    for (const m of [0o644, 0o604, 0o660, 0o666, 0o601]) expect(isPrivateMode(m)).toBe(false);
  });

  it("checks the database and every -journal/-wal/-shm sidecar; never chmods", () => {
    const p = join(dir, "x.sqlite");
    expect(() => assertPrivateDbFiles(p)).not.toThrow(); // nothing yet: created later under umask 027
    writeFileSync(p, "");
    chmodSync(p, 0o640);
    expect(() => assertPrivateDbFiles(p)).not.toThrow();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const f = `${p}${suffix}`;
      writeFileSync(f, "");
      chmodSync(f, 0o644);
      expect(() => assertPrivateDbFiles(p)).toThrow(InsecureFileError);
      expect(statSync(f).mode & 0o777).toBe(0o644); // left as found
      chmodSync(f, 0o640);
    }
    expect(() => assertPrivateDbFiles(p)).not.toThrow();
  });

  it("a per-vault index database that is world-readable is refused before it is opened", () => {
    const idx = new VaultIndexers({
      dir: join(dir, "index"),
      cfg: { chainId: 31337 } as NetworkConfig,
      client: {} as PublicClient,
    });
    const v = A(7);
    writeFileSync(idx.pathFor(v), "");
    chmodSync(idx.pathFor(v), 0o644);
    expect(() => idx.get(v, 1n)).toThrow(InsecureFileError);
  });
});

// ---------------------------------------------------------------------------------------------------- T5
interface Chain {
  head: bigint;
  finalized?: bigint | TagFailure;
  safe?: bigint | TagFailure;
  receipt?: Record<string, unknown> | "missing" | "rpc_down";
  canonical: Record<string, Hex>;
  code: Hex;
  chainId: number;
}
const VAULT = A(0xabc);
const OWNER = A(0xdef);
const DEPLOY_TX = H(0x77);
const RUNTIME = `0x${"5a".repeat(64)}` as Hex;
const expectation: ExpectationFor = (t) => ({
  chainId: 44005,
  address: t.vault,
  runtimeLength: 64,
  maskedRuntimeKeccak: keccak256(RUNTIME),
  immutables: [],
});
/** RPC answers for a block tag. Only "unsupported" is an explicit unsupported-tag error. */
type TagFailure =
  | "unsupported"
  | "invalid_params"
  | "method_not_found"
  | "not_found"
  | "null"
  | "malformed"
  | "timeout"
  | "http429"
  | "http503";
function tagError(tag: string, f: TagFailure): Error | undefined {
  const rpc = (code: number, message: string) => Object.assign(new Error(message), { code });
  const http = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { name: "HttpRequestError", status });
  switch (f) {
    case "unsupported":
      return rpc(-32602, `block tag ${tag} is not supported`);
    case "invalid_params":
      return rpc(-32602, "invalid params");
    case "method_not_found":
      return rpc(-32601, "the method eth_getBlockByNumber does not exist/is not available");
    case "not_found":
      return rpc(-32000, `${tag} block not found`);
    case "timeout":
      return Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" });
    case "http429":
      return http(429);
    case "http503":
      return http(503);
    default:
      return undefined; // "null" / "malformed": an answer, not an error
  }
}

function stub(c: Chain): PublicClient {
  return {
    getChainId: async () => c.chainId,
    getBlockNumber: async () => c.head,
    getBlock: async (a: { blockTag?: "finalized" | "safe"; blockNumber?: bigint }) => {
      if (a.blockTag) {
        const v = c[a.blockTag];
        const f: bigint | TagFailure = v ?? "unsupported"; // absent in the fixture = explicitly unsupported
        if (typeof f === "string") {
          const err = tagError(a.blockTag, f);
          if (err) throw err;
          if (f === "null") return null as never;
          return { number: null };
        }
        return { number: f };
      }
      return { number: a.blockNumber, hash: c.canonical[String(a.blockNumber)] ?? H(0xdead) };
    },
    getTransactionReceipt: async () => {
      if (c.receipt === "missing")
        throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
      if (c.receipt === "rpc_down") throw new Error("fetch failed");
      return c.receipt;
    },
    getCode: async () => c.code,
  } as unknown as PublicClient;
}
const receiptAt = (blockNumber: bigint, blockHash: Hex, extra: Record<string, unknown> = {}) => ({
  status: "success",
  to: null,
  contractAddress: VAULT,
  from: OWNER,
  blockNumber,
  blockHash,
  ...extra,
});
const chain = (o: Partial<Chain> = {}): Chain => ({
  chainId: 44005,
  head: 1_000n,
  finalized: 900n,
  safe: 950n,
  receipt: receiptAt(100n, H(100)),
  canonical: { "100": H(100) },
  code: RUNTIME,
  ...o,
});

describe("T5 finality policy", () => {
  it("uses finalized, but never fewer than the explicit confirmations", async () => {
    expect(await finalBlock(stub(chain()))).toEqual({ number: 900n, source: "finalized" });
    // RPC aliasing finalized to latest: the 12-confirmation floor applies
    expect((await finalBlock(stub(chain({ finalized: 1_000n })))).number).toBe(989n);
  });
  it("falls back to safe, then to 12 confirmations when no tag is supported", async () => {
    expect(await finalBlock(stub(chain({ finalized: "unsupported" })))).toEqual({
      number: 950n,
      source: "safe",
    });
    expect(await finalBlock(stub(chain({ finalized: "unsupported", safe: "unsupported" })))).toEqual({
      number: 989n,
      source: "12 confirmations",
    });
  });
  it.each([
    "invalid_params",
    "method_not_found",
    "not_found",
    "null",
    "malformed",
    "timeout",
    "http429",
    "http503",
  ] as const)("%s for a tag is chain_unavailable: never a fallback to safe or confirmations", async (f) => {
    await expect(finalBlock(stub(chain({ finalized: f })))).rejects.toMatchObject({
      code: "chain_unavailable",
    });
    await expect(finalBlock(stub(chain({ finalized: "unsupported", safe: f })))).rejects.toMatchObject({
      code: "chain_unavailable",
    });
  });
  it("a finality tag above head fails closed", async () => {
    await expect(finalBlock(stub(chain({ finalized: 1_001n })))).rejects.toMatchObject({
      code: "chain_unavailable",
    });
  });
  it("nested errors: any HTTP status anywhere refuses; only the innermost JSON-RPC error is judged", () => {
    const rpcErr = (message: string, cause?: unknown) =>
      Object.assign(new Error(message), { code: -32602, ...(cause ? { cause } : {}) });
    const httpErr = (status: number, cause?: unknown) =>
      Object.assign(new Error(`HTTP ${status}`), {
        name: "HttpRequestError",
        status,
        ...(cause ? { cause } : {}),
      });
    const unsupported = "block tag finalized is not supported";
    expect(isUnsupportedBlockTagError(httpErr(429, rpcErr(unsupported)))).toBe(false);
    expect(isUnsupportedBlockTagError(httpErr(503, rpcErr(unsupported)))).toBe(false);
    expect(isUnsupportedBlockTagError(rpcErr(unsupported, rpcErr("invalid params")))).toBe(false);
    expect(isUnsupportedBlockTagError(rpcErr("invalid params", rpcErr(unsupported)))).toBe(true);
    expect(isUnsupportedBlockTagError(rpcErr("outer", httpErr(503, rpcErr(unsupported))))).toBe(false);
    expect(
      isUnsupportedBlockTagError(
        Object.assign(new Error("x"), { cause: httpErr(429, { message: unsupported }) }),
      ),
    ).toBe(false);
  });
  it("only explicit unsupported-tag wording counts (viem cause chain walked); codes alone never do", () => {
    const wrapped = (inner: Error | undefined) => Object.assign(new Error("outer"), { cause: inner });
    expect(isUnsupportedBlockTagError(wrapped(tagError("finalized", "unsupported")))).toBe(true);
    for (const f of [
      "invalid_params",
      "method_not_found",
      "not_found",
      "timeout",
      "http429",
      "http503",
    ] as const)
      expect(isUnsupportedBlockTagError(wrapped(tagError("finalized", f))), f).toBe(false);
    expect(isUnsupportedBlockTagError({ code: -39001, message: "Unknown block" })).toBe(false);
  });
  it("registration: a receipt RPC failure is chain_unavailable (retryable), not deploy_tx_not_found", async () => {
    const v = (c: Chain) =>
      verifyVaultDeployment(stub(c), {
        chainId: 44005,
        owner: OWNER,
        deployTx: DEPLOY_TX,
        expectationFor: expectation,
      });
    await expect(v(chain({ receipt: "rpc_down" }))).rejects.toMatchObject({ code: "chain_unavailable" });
    await expect(v(chain({ receipt: "missing" }))).rejects.toMatchObject({ code: "deploy_tx_not_found" });
    await expect(v(chain({ finalized: "timeout" }))).rejects.toMatchObject({ code: "chain_unavailable" });
  });
  it("refuses a non-positive confirmation policy", async () => {
    await expect(finalBlock(stub(chain()), { tags: [], confirmations: 0 })).rejects.toThrow();
  });
});

describe("T5 deployment re-verification (canonical chain)", () => {
  const rec = (o: Partial<{ deployBlock: bigint; deployBlockHash: Hex | null }> = {}) => ({
    vaultAddress: VAULT,
    deployTx: DEPLOY_TX,
    deployBlock: 100n,
    deployBlockHash: H(100) as Hex | null,
    ...o,
  });
  const rv = (c: Chain, r = rec()) =>
    reverifyDeployment(stub(c), { chainId: 44005, vault: r, owner: OWNER, expectationFor: expectation });

  it("consistent deployment -> ok", async () => {
    expect((await rv(chain())).kind).toBe("ok");
  });
  it("missing tx, failed tx, other address, other deployer, wrong code -> invalid", async () => {
    expect(await rv(chain({ receipt: "missing" }))).toEqual({ kind: "invalid", reason: "deploy_tx_missing" });
    expect(await rv(chain({ receipt: receiptAt(100n, H(100), { status: "reverted" }) }))).toEqual({
      kind: "invalid",
      reason: "deploy_tx_inconsistent",
    });
    expect(await rv(chain({ receipt: receiptAt(100n, H(100), { contractAddress: A(1) }) }))).toEqual({
      kind: "invalid",
      reason: "deploy_address_mismatch",
    });
    expect(await rv(chain({ receipt: receiptAt(100n, H(100), { from: A(2) }) }))).toEqual({
      kind: "invalid",
      reason: "deployer_not_owner",
    });
    expect(await rv(chain({ code: "0x" }))).toEqual({ kind: "invalid", reason: "vault_runtime_mismatch" });
  });
  it("not final or not in the canonical block -> invalid", async () => {
    expect(await rv(chain({ finalized: 99n }))).toEqual({ kind: "invalid", reason: "deploy_not_final" });
    expect(await rv(chain({ canonical: { "100": H(0xbad) } }))).toEqual({
      kind: "invalid",
      reason: "deploy_not_canonical",
    });
  });
  it("same tx in another final block (reorg) -> moved", async () => {
    const r = await rv(chain({ receipt: receiptAt(104n, H(104)), canonical: { "104": H(104) } }));
    expect(r).toEqual({ kind: "moved", deployBlock: 104n, deployBlockHash: H(104) });
    // same height, different block hash -> moved as well
    expect((await rv(chain(), rec({ deployBlockHash: H(0x99) }))).kind).toBe("moved");
  });
  it("RPC failure or wrong chain throws: nothing is decided", async () => {
    await expect(rv(chain({ receipt: "rpc_down" }))).rejects.toThrow();
    await expect(rv(chain({ chainId: 1 }))).rejects.toThrow(/expected 44005/);
  });
});

describe("T5 deployment guard (fail closed, rebuild on identity change)", () => {
  async function setup(c: Chain) {
    const reg = new TenantRegistry(join(dir, "t.sqlite"));
    const owner = await (async () => {
      const o = privateKeyToAccount(generatePrivateKey());
      reg.ensureTenant(P("a"));
      const ch = reg.createOwnerChallenge(P("a"), o.address, SIWE);
      await reg.proveOwner(P("a"), ch.nonce, await o.signMessage({ message: ch.message }), SIWE);
      return o.address;
    })();
    reg.registerVault(P("a"), {
      vaultAddress: VAULT,
      deployTx: DEPLOY_TX,
      deployBlock: 100n,
      deployBlockHash: H(100),
      owner,
    });
    const indexers = new VaultIndexers({
      dir: join(dir, "index"),
      cfg: { chainId: 44005 } as NetworkConfig,
      client: stub(c),
    });
    const resets: Address[] = [];
    const guard = new DeploymentGuard({
      registry: reg,
      indexers,
      client: stub(c), // closes over `c`: tests change the chain between passes
      chainId: 44005,
      expectationFor: expectation,
      onReset: (v) => resets.push(v),
    });
    // the stub must name the registered Owner as deployer
    if (c.receipt && typeof c.receipt === "object") c.receipt.from = owner;
    return { reg, indexers, guard, resets };
  }

  it("nothing is synced before verification; a consistent deployment becomes syncable", async () => {
    const { reg, guard } = await setup(chain());
    expect(guard.syncable()).toEqual([]);
    expect(await guard.reconcile()).toEqual({ [VAULT]: "verified" });
    expect(guard.syncable().map((v) => v.vaultAddress)).toEqual([VAULT]);
    reg.close();
  });

  it("an RPC outage changes nothing and keeps the vault unsynced", async () => {
    const { reg, guard } = await setup(chain({ receipt: "rpc_down" }));
    expect(Object.values(await guard.reconcile())[0]).toMatch(/^unverified/);
    expect(guard.syncable()).toEqual([]);
    expect(reg.registeredVault(VAULT)).toBeDefined(); // not suspended on a transport error
    reg.close();
  });

  it("a missing deployment suspends the vault (not registered for the Provider, not served), restored once it verifies", async () => {
    const c = chain({ receipt: "missing" });
    const { reg, guard } = await setup(c);
    expect(await guard.reconcile()).toEqual({ [VAULT]: "suspended: deploy_tx_missing" });
    expect(reg.registeredVault(VAULT)).toBeUndefined();
    expect(reg.allVaults()).toEqual([]);
    expect(reg.allVaults({ includeSuspended: true })[0]?.suspendedReason).toBe("deploy_tx_missing");
    expect(guard.syncable()).toEqual([]);
    // the tx reappears (e.g. re-included) and is final again -> restored
    c.receipt = receiptAt(100n, H(100), { from: reg.allVaults({ includeSuspended: true })[0]?.ownerAddress });
    expect(await guard.reconcile()).toEqual({ [VAULT]: "verified" });
    expect(reg.registeredVault(VAULT)?.suspendedAt).toBeNull();
    reg.close();
  });

  it("a deployment that moved to another final block updates the registry and rebuilds the index", async () => {
    const c = chain({ receipt: receiptAt(104n, H(104)), canonical: { "104": H(104) } });
    const { reg, indexers, guard, resets } = await setup(c);
    const path = indexers.pathFor(VAULT);
    writeFileSync(path, "stale index of the old deployment block");
    chmodSync(path, 0o640);
    expect(await guard.reconcile()).toEqual({ [VAULT]: "rebuilt: deployment now at block 104" });
    const v = reg.registeredVault(VAULT);
    expect(v?.deployBlock).toBe(104n);
    expect(v?.deployBlockHash).toBe(H(104));
    expect(existsSync(path)).toBe(false); // dropped; rebuilt from block 104 on the next get()
    expect(resets).toEqual([VAULT]);
    reg.close();
  });

  it("registry migration: an older vaults table gains the new columns; old rows read as unsuspended", () => {
    const p = join(dir, "old.sqlite");
    const db = new DatabaseSync(p);
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE vaults (vault_address TEXT PRIMARY KEY CHECK (length(vault_address) = 42),
        tenant_id TEXT NOT NULL, deploy_tx TEXT NOT NULL UNIQUE, deploy_block INTEGER NOT NULL,
        runtime_verified_at INTEGER NOT NULL)`);
    db.close();
    const reg = new TenantRegistry(p);
    const cols = (reg.db.prepare("PRAGMA table_info(vaults)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["deploy_block_hash", "suspended_at", "suspended_reason"]));
    reg.close();
  });
});
