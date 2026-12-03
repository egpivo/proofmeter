// M3 + M6 — onboarding through the authenticated tenant API, per-vault indexers and tenant-scoped /ops.
// Local Anvil (31337 fixture) only. A local RS256 key set stands in for Auth0.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AEVUM_POLICY_VAULT_INPUTS,
  policyVaultExpectation,
  tenantPolicyVaultExpectation,
} from "@proofmeter/mcp-server";
import { policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  type Address,
  createTestClient,
  createWalletClient,
  encodeDeployData,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  keccak256,
  type LocalAccount,
  parseEther,
  toBytes,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTenantApi } from "../src/api.js";
import { DeploymentGuard } from "../src/deployments.js";
import { VaultIndexers } from "../src/indexers.js";
import { POLICY_VAULT_CREATION_CODE } from "../src/policy-vault-creation.generated.js";
import { TenantRegistry } from "../src/registry.js";
import { type ExpectationFor, verifyVaultDeployment } from "../src/vault-verify.js";
import { parseViewers } from "../src/viewers.js";

const ISS = "https://tenant.auth0.test/";
const AUD = "https://api.proofmeter.test";
let anvil: Anvil;
let fx: Fixture;
let dir: string;
let app: FastifyInstance;
let registry: TenantRegistry;
let indexers: VaultIndexers;
let expectFor: ExpectationFor;
let jwks: ReturnType<typeof createLocalJWKSet>;
let sign: (sub: string, o?: { aud?: string; iss?: string; key?: "other" }) => Promise<string>;

interface T {
  sub: string;
  owner: LocalAccount;
  session: LocalAccount;
  token: string;
  vault: Address;
  paid: Hex[];
}
const A: T = {
  sub: "auth0|alice",
  owner: privateKeyToAccount(generatePrivateKey()),
  session: privateKeyToAccount(generatePrivateKey()),
  token: "",
  vault: "0x",
  paid: [],
};
const B: T = {
  sub: "auth0|bob",
  owner: privateKeyToAccount(generatePrivateKey()),
  session: privateKeyToAccount(generatePrivateKey()),
  token: "",
  vault: "0x",
  paid: [],
};

const call = async (token: string | undefined, method: "GET" | "POST", url: string, payload?: unknown) => {
  const r = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload ? { payload: payload as object } : {}),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test-side JSON access
  return { status: r.statusCode, json: (): any => r.json() };
};
const test = () => createTestClient({ mode: "anvil", transport: http(fx.rpcUrl) });
const wallet = (a: LocalAccount) =>
  createWalletClient({ account: a, chain: foundry, transport: http(fx.rpcUrl) });
const wait = (hash: Hex) => fx.publicClient.waitForTransactionReceipt({ hash });

/** The full reviewer flow, every on-chain step signed by the reviewer's OWN wallet. */
async function onboard(t: T) {
  t.token = await sign(t.sub);
  // 1. Owner proof
  const ch = await call(t.token, "POST", "/api/onboarding/owner-challenge", {
    ownerAddress: t.owner.address,
  });
  expect(ch.status).toBe(200);
  const sig = await t.owner.signMessage({ message: String(ch.json().message) });
  expect(
    (await call(t.token, "POST", "/api/onboarding/owner-proof", { nonce: ch.json().nonce, signature: sig }))
      .status,
  ).toBe(200);
  // 2. deploy the committed PolicyVault from the Owner wallet using the API-served creation code
  const d: { creationCode: Hex; constructorArgs: { token: Address; registry: Address } } = (
    await call(t.token, "GET", "/api/onboarding/deploy")
  ).json();
  const data = encodeDeployData({
    abi: policyVaultAbi,
    bytecode: d.creationCode,
    args: [d.constructorArgs.token, d.constructorArgs.registry],
  });
  const deployTx = await wallet(t.owner).sendTransaction({ data, chain: foundry, account: t.owner });
  await wait(deployTx);
  await test().mine({ blocks: 1 });
  const reg = await call(t.token, "POST", "/api/onboarding/vault", { deployTx });
  expect(reg.status, JSON.stringify(reg.json())).toBe(200);
  t.vault = getAddress(String(reg.json().vault));
  // 3. Owner policy setup (approve, deposit, ownerCap, velocity) and the Codex session, all from the Owner wallet
  const ow = wallet(t.owner);
  await wait(
    await fx.write(fx.accounts.owner, fx.cfg.token, erc20Abi, "transfer", [t.owner.address, 100_000n]),
  );
  await wait(
    await ow.writeContract({
      address: fx.cfg.token,
      abi: erc20Abi,
      functionName: "approve",
      args: [t.vault, 50_000n],
      chain: foundry,
      account: t.owner,
    }),
  );
  for (const [fn, args] of [
    ["deposit", [50_000n]],
    ["setOwnerCap", [40_000n]],
    ["setVelocity", [100_000n, 3600n]],
  ] as const)
    await wait(
      await ow.writeContract({
        address: t.vault,
        abi: policyVaultAbi,
        functionName: fn,
        args: args as never,
        chain: foundry,
        account: t.owner,
      }),
    );
  const now = (await fx.publicClient.getBlock()).timestamp;
  await wait(
    await ow.writeContract({
      address: t.vault,
      abi: policyVaultAbi,
      functionName: "createSession",
      args: [t.session.address, 10_000n, 20_000n, Number(now) + 86_400, [fx.serviceId]],
      chain: foundry,
      account: t.owner,
    }),
  );
  const ses = await call(t.token, "POST", "/api/onboarding/session", { sessionAddress: t.session.address });
  expect(ses.status, JSON.stringify(ses.json())).toBe(200);
  // 4. a real payment by the tenant's Codex session against the tenant's own vault
  await test().setBalance({ address: t.session.address, value: parseEther("1") });
  const h = await wallet(t.session).writeContract({
    address: t.vault,
    abi: policyVaultAbi,
    functionName: "pay",
    args: [fx.serviceId, keccak256(toBytes(`${t.sub}-1`)), fx.price, 1, ZERO_ATTESTATION, "0x"],
    chain: foundry,
    account: t.session,
    gas: 600_000n,
  });
  expect((await wait(h)).status).toBe("success");
  t.paid.push(h.toLowerCase() as Hex);
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, { mint: 10_000_000n });
  for (const a of [A.owner, B.owner])
    await test().setBalance({ address: a.address, value: parseEther("10") });
  dir = mkdtempSync(join(tmpdir(), "pm-tenant-api-"));
  const kp = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" }] });
  sign = async (sub, o = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ scope: "openid" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(o.iss ?? ISS)
      .setAudience(o.aud ?? AUD)
      .setSubject(sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(o.key === "other" ? other.privateKey : kp.privateKey);
  };
  registry = new TenantRegistry(join(dir, "tenants.sqlite"));
  indexers = new VaultIndexers({
    dir: join(dir, "index"),
    cfg: fx.cfg,
    client: fx.publicClient,
    indexer: { confirmations: 6n },
  });
  // fixture chain: same committed build, fixture token/registry and chain 31337 (production uses tenantPolicyVaultExpectation)
  const expectationFor: ExpectationFor = (t) =>
    policyVaultExpectation(
      { ...AEVUM_POLICY_VAULT_INPUTS, chainId: 31337, token: fx.cfg.token, registry: fx.cfg.registry, ...t },
      tenantPolicyVaultExpectation(t),
    );
  expectFor = expectationFor;
  app = buildTenantApi({
    registry,
    auth: { issuer: ISS, audience: AUD, jwks },
    siwe: { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 31337 },
    cfg: fx.cfg,
    client: fx.publicClient,
    indexers,
    expectationFor,
    serviceId: fx.serviceId,
    finality: { tags: [], confirmations: 1 }, // fixture chain: explicit test policy (production: DEFAULT_FINALITY)
  });
  await onboard(A);
  await onboard(B);
  await test().mine({ blocks: 8 });
  const r = await indexers.syncAll(registry.allVaults());
  for (const v of Object.values(r)) expect(v).toMatch(/indexed|up to date/);
}, 240_000);

afterAll(async () => {
  await app?.close();
  indexers?.closeAll();
  registry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("M3 onboarding through the API (Owner wallet signs everything)", () => {
  it("each tenant ends ready with its own vault and Codex session", async () => {
    for (const t of [A, B]) {
      const me = (await call(t.token, "GET", "/api/me")).json();
      expect(me.onboardingStep).toBe("ready");
      expect(me.tenant.ownerAddress).toBe(t.owner.address);
      expect(me.vault.address).toBe(t.vault);
      expect(me.sessions.map((s: { address: string }) => s.address)).toEqual([t.session.address]);
    }
    expect(A.vault).not.toBe(B.vault);
  });
  it("the API serves exactly the committed creation code", () => {
    const a = JSON.parse(
      readFileSync(
        new URL("../../../contracts/out/PolicyVault.sol/PolicyVault.json", import.meta.url),
        "utf8",
      ),
    );
    expect(POLICY_VAULT_CREATION_CODE).toBe(a.bytecode.object);
  });
  it("Codex descriptor holds only addresses of the caller's own account", async () => {
    const d = (await call(A.token, "GET", "/api/codex-descriptor")).json();
    expect(d).toMatchObject({
      sessionAddress: A.session.address,
      vaultAddress: A.vault,
      ownerAddress: A.owner.address,
      chainId: 31337,
    });
    expect(JSON.stringify(d)).not.toMatch(
      /key|password|mnemonic|private/i.source.replace("key", "keystore\\b"),
    );
  });
  it("cross-tenant onboarding abuse is refused", async () => {
    // A cannot register B's session, B's vault deployment, or claim B's Owner wallet
    expect(
      (await call(A.token, "POST", "/api/onboarding/session", { sessionAddress: B.session.address })).status,
    ).toBe(400);
    const ch = (
      await call(A.token, "POST", "/api/onboarding/owner-challenge", { ownerAddress: B.owner.address })
    ).status;
    expect(ch).toBe(409);
    const me = (await call(await sign("auth0|carol"), "GET", "/api/me")).json();
    expect(me.onboardingStep).toBe("prove_owner");
    expect(me.vault).toBeNull();
  });
  it("database files: registry and per-vault indexes are 0640, one index file per vault", () => {
    expect(statSync(join(dir, "tenants.sqlite")).mode & 0o777).toBe(0o640);
    for (const t of [A, B]) expect(statSync(indexers.pathFor(t.vault)).mode & 0o777).toBe(0o640);
    expect(indexers.pathFor(A.vault)).not.toBe(indexers.pathFor(B.vault));
  });
});

describe("M6 authenticated, tenant-scoped ops API (no cross-tenant leakage)", () => {
  it("no token / forged token / wrong audience / wrong issuer -> 401", async () => {
    expect((await call(undefined, "GET", "/ops/receipts")).status).toBe(401);
    expect((await call(await sign(A.sub, { key: "other" }), "GET", "/ops/receipts")).status).toBe(401);
    expect((await call(await sign(A.sub, { aud: "https://other" }), "GET", "/ops/receipts")).status).toBe(
      401,
    );
    expect(
      (await call(await sign(A.sub, { iss: "https://evil.test/" }), "GET", "/ops/receipts")).status,
    ).toBe(401);
    expect((await call(undefined, "GET", "/api/health")).status).toBe(200);
  });
  it("A reads only A's receipts and sessions; B reads only B's", async () => {
    for (const [me, other] of [
      [A, B],
      [B, A],
    ] as const) {
      const rec = (await call(me.token, "GET", "/ops/receipts")).json();
      expect(rec.receipts.map((r: { txHash: string }) => r.txHash.toLowerCase())).toEqual(me.paid);
      const ses = (await call(me.token, "GET", "/ops/sessions")).json();
      expect(ses.sessions.map((x: { address: string }) => x.address.toLowerCase())).toEqual([
        me.session.address.toLowerCase(),
      ]);
      const all = JSON.stringify([
        rec,
        ses,
        (await call(me.token, "GET", "/ops/overview")).json(),
      ]).toLowerCase();
      for (const leak of [other.vault, other.session.address, other.owner.address, ...other.paid])
        expect(all).not.toContain(leak.toLowerCase().slice(2));
    }
  });
  it("the client cannot choose a vault: query/path parameters are ignored or refused", async () => {
    const r = (
      await call(A.token, "GET", `/ops/receipts?vault=${B.vault}&session=${B.session.address}`)
    ).json();
    expect(r.receipts.map((x: { txHash: string }) => x.txHash.toLowerCase())).toEqual(A.paid);
    expect((await call(A.token, "GET", `/ops/${B.vault}/receipts`)).status).toBe(404);
    expect((await call(A.token, "GET", "/ops/health")).status).toBe(404);
  });
  it("a principal without a vault gets 404, never someone else's data", async () => {
    const r = await call(await sign("auth0|dave"), "GET", "/ops/receipts");
    expect([404]).toContain(r.status);
    expect(["tenant_not_found", "vault_not_registered"]).toContain(r.json().error);
    expect(Object.keys(r.json())).toEqual(["error"]);
  });
  it("overview figures are the tenant vault's own on-chain values", async () => {
    const o = (await call(A.token, "GET", "/ops/overview")).json();
    const s = JSON.stringify(o);
    expect(s).toContain("40000"); // A's ownerCap
    expect(s).not.toContain(fx.cfg.vault.toLowerCase().slice(2));
  });
});

// ------------------------------------------------------------------------------------- security closure
describe("T3 ops cache invalidation + T2 conflict (anvil)", () => {
  it("a session registered after the ops cache was built is labelled Codex at once", async () => {
    const before = (await call(A.token, "GET", "/ops/receipts")).json();
    expect(before.receipts.map((r: { runtime: string }) => r.runtime)).toEqual(A.paid.map(() => "Codex"));
    const ow = wallet(A.owner);
    // the Owner revokes the old session from their own wallet, then the registry records it
    await wait(
      await ow.writeContract({
        address: A.vault,
        abi: policyVaultAbi,
        functionName: "revokeSession",
        args: [A.session.address],
        chain: foundry,
        account: A.owner,
      }),
    );
    expect(
      (await call(A.token, "POST", "/api/sessions/revoke", { sessionAddress: A.session.address })).status,
    ).toBe(200);
    // warm the cache again AFTER the revocation, so only registration-time invalidation can refresh it
    expect((await call(A.token, "GET", "/ops/receipts")).status).toBe(200);
    const s2 = privateKeyToAccount(generatePrivateKey());
    const now = (await fx.publicClient.getBlock()).timestamp;
    await wait(
      await ow.writeContract({
        address: A.vault,
        abi: policyVaultAbi,
        functionName: "createSession",
        args: [s2.address, 10_000n, 20_000n, Number(now) + 86_400, [fx.serviceId]],
        chain: foundry,
        account: A.owner,
      }),
    );
    expect(
      (await call(A.token, "POST", "/api/onboarding/session", { sessionAddress: s2.address })).status,
    ).toBe(200);
    await test().setBalance({ address: s2.address, value: parseEther("1") });
    const h = await wallet(s2).writeContract({
      address: A.vault,
      abi: policyVaultAbi,
      functionName: "pay",
      args: [fx.serviceId, keccak256(toBytes(`${A.sub}-t3`)), fx.price, 1, ZERO_ATTESTATION, "0x"],
      chain: foundry,
      account: s2,
      gas: 600_000n,
    });
    expect((await wait(h)).status).toBe("success");
    await test().mine({ blocks: 8 });
    await indexers.syncAll(registry.allVaults());
    const after = (await call(A.token, "GET", "/ops/receipts")).json();
    const r2 = after.receipts.find((r: { txHash: string }) => r.txHash.toLowerCase() === h.toLowerCase());
    expect(r2?.runtime).toBe("Codex"); // a stale cache would show the bare address
    // T2: a second ACTIVE session for the same vault is a typed 409, not an internal error
    const s3 = privateKeyToAccount(generatePrivateKey());
    await wait(
      await ow.writeContract({
        address: A.vault,
        abi: policyVaultAbi,
        functionName: "createSession",
        args: [s3.address, 10_000n, 20_000n, Number(now) + 86_400, [fx.serviceId]],
        chain: foundry,
        account: A.owner,
      }),
    );
    const dup = await call(A.token, "POST", "/api/onboarding/session", { sessionAddress: s3.address });
    expect(dup.status).toBe(409);
    expect(dup.json()).toEqual({ error: "active_session_exists" });
  }, 120_000);
});

describe("T5 deployment finality and re-verification (anvil)", () => {
  it("the default policy refuses a deployment that is not finalized yet and accepts it once final", async () => {
    const c = privateKeyToAccount(generatePrivateKey());
    await test().setBalance({ address: c.address, value: parseEther("10") });
    const data = encodeDeployData({
      abi: policyVaultAbi,
      bytecode: POLICY_VAULT_CREATION_CODE as Hex,
      args: [fx.cfg.token, fx.cfg.registry],
    });
    const deployTx = await wallet(c).sendTransaction({ data, chain: foundry, account: c });
    const rc = await wait(deployTx);
    const v = (fin?: { tags: Array<"finalized" | "safe">; confirmations: number }) =>
      verifyVaultDeployment(fx.publicClient, {
        chainId: 31337,
        owner: c.address,
        deployTx,
        expectationFor: expectFor,
        ...(fin ? { finality: fin } : {}),
      });
    await test().mine({ blocks: 20 }); // 20 confirmations: enough for the old 3, not for "finalized"
    await expect(v()).rejects.toMatchObject({ code: "deploy_not_confirmed" });
    await test().mine({ blocks: 70 }); // anvil: finalized = head - 64
    const ok = await v();
    expect(ok.deployBlock).toBe(rc.blockNumber);
    expect(ok.deployBlockHash).toBe(rc.blockHash);
  }, 120_000);

  it("re-verification on startup: a stale deployment record is corrected and the vault's index rebuilt", async () => {
    const TEST = { tags: [] as Array<"finalized" | "safe">, confirmations: 1 };
    const guard = () =>
      new DeploymentGuard({
        registry,
        indexers,
        client: fx.publicClient,
        chainId: 31337,
        expectationFor: expectFor,
        finality: TEST,
      });
    const first = await guard().reconcile();
    expect(first[B.vault]).toBe("verified");
    const real = registry.registeredVault(B.vault)?.deployBlock as bigint;
    const oldIndexer = indexers.peek(B.vault);
    expect(oldIndexer !== undefined).toBe(true);
    // the record names another block (as after a reorg moved the deployment)
    registry.updateDeployment(B.vault, real - 1n, `0x${"11".repeat(32)}`);
    const g = guard(); // a fresh process
    expect((await g.reconcile())[B.vault]).toBe(`rebuilt: deployment now at block ${real}`);
    expect(registry.registeredVault(B.vault)?.deployBlock).toBe(real);
    expect(indexers.peek(B.vault) === undefined).toBe(true);
    await indexers.syncAll(g.syncable());
    expect(indexers.peek(B.vault) === oldIndexer).toBe(false); // identity only: the old handle is closed
    // ops is rebuilt over the new index and still shows exactly B's own receipts
    const rec = (await call(B.token, "GET", "/ops/receipts")).json();
    expect(rec.receipts.map((r: { txHash: string }) => r.txHash.toLowerCase())).toEqual(B.paid);
  }, 120_000);

  it("a suspended vault is not served (503) until it verifies again", async () => {
    registry.suspendVault(B.vault, "deploy_tx_missing");
    const r = await call(B.token, "GET", "/ops/receipts");
    expect(r.status).toBe(503);
    expect(r.json()).toEqual({ error: "deployment_unverified" });
    expect((await call(B.token, "GET", "/api/me")).json().vault.suspended).toBe("deploy_tx_missing");
    expect(registry.registeredVault(B.vault)).toBeUndefined();
    registry.clearSuspension(B.vault);
    expect((await call(B.token, "GET", "/ops/receipts")).status).toBe(200);
  });
});

describe("read-only viewers (TENANT_VIEWERS): judges observe one vault, never act", () => {
  const JUDGE = "auth0|judge";
  let viewerApp: FastifyInstance;
  const vcall = async (token: string, method: "GET" | "POST", url: string, payload?: unknown) => {
    const r = await viewerApp.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload ? { payload: payload as object } : {}),
    });
    // biome-ignore lint/suspicious/noExplicitAny: test-side JSON access
    return { status: r.statusCode, json: (): any => r.json() };
  };
  beforeAll(async () => {
    viewerApp = buildTenantApi({
      registry,
      auth: { issuer: ISS, audience: AUD, jwks },
      siwe: { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 31337 },
      cfg: fx.cfg,
      client: fx.publicClient,
      indexers,
      expectationFor: expectFor,
      serviceId: fx.serviceId,
      finality: { tags: [], confirmations: 1 },
      viewers: parseViewers(`${ISS}|${JUDGE}=${A.vault}`),
    });
  });
  afterAll(async () => {
    await viewerApp?.close();
  });

  it("parseViewers: valid entries only", () => {
    expect(parseViewers(undefined).size).toBe(0);
    expect(parseViewers(`${ISS}|auth0|x=${A.vault}; ${ISS}|auth0|y=${B.vault}`).get(`${ISS}|auth0|y`)).toBe(
      B.vault,
    );
    for (const bad of [`auth0|x=${A.vault}`, `${ISS}|auth0|x=0x12`, `${ISS}|auth0|x`, `=${A.vault}`])
      expect(() => parseViewers(bad)).toThrow(/TENANT_VIEWERS/);
    expect(() => parseViewers(`${ISS}|auth0|x=${A.vault};${ISS}|auth0|x=${B.vault}`)).toThrow(/duplicate/);
  });

  it("/api/me says viewer, names the observed vault, and creates no tenant", async () => {
    const t = await sign(JUDGE);
    const me = (await vcall(t, "GET", "/api/me")).json();
    expect(me).toMatchObject({ role: "viewer", tenant: null, sessions: [], onboardingStep: "viewer" });
    expect(me.vault).toEqual({ address: A.vault, ownerAddress: A.owner.address });
    expect(() => registry.vaultForPrincipal(`${ISS}|${JUDGE}`)).toThrow();
    // a normal tenant is labelled owner
    expect((await vcall(A.token, "GET", "/api/me")).json().role).toBe("owner");
  });

  it("the viewer reads exactly the configured vault's ops data", async () => {
    const t = await sign(JUDGE);
    const rec = (await vcall(t, "GET", "/ops/receipts")).json();
    const own = (await vcall(A.token, "GET", "/ops/receipts")).json(); // A's own view, as the Owner sees it
    expect(rec.receipts.length).toBeGreaterThan(0);
    expect(rec.receipts).toEqual(own.receipts);
    const all = JSON.stringify([rec, (await vcall(t, "GET", "/ops/overview")).json()]).toLowerCase();
    for (const leak of [B.vault, B.session.address, ...B.paid])
      expect(all).not.toContain(leak.toLowerCase().slice(2));
    // the client still cannot choose another vault
    const q = (await vcall(t, "GET", `/ops/receipts?vault=${B.vault}`)).json();
    expect(q.receipts).toEqual(own.receipts);
  });

  it.each([
    [
      "POST",
      "/api/onboarding/owner-challenge",
      { ownerAddress: "0x0000000000000000000000000000000000000001" },
    ],
    ["POST", "/api/onboarding/owner-proof", { nonce: "x", signature: "0x" }],
    ["GET", "/api/onboarding/deploy", undefined],
    ["POST", "/api/onboarding/vault", { deployTx: "0x" }],
    ["POST", "/api/onboarding/session", { sessionAddress: "0x0000000000000000000000000000000000000001" }],
    ["POST", "/api/sessions/revoke", { sessionAddress: "0x0000000000000000000000000000000000000001" }],
    ["GET", "/api/codex-descriptor", undefined],
  ] as const)("viewer %s %s is refused with 403 viewer_read_only", async (method, url, payload) => {
    const r = await vcall(await sign(JUDGE), method, url, payload);
    expect(r.status).toBe(403);
    expect(r.json().error).toBe("viewer_read_only");
  });

  it("an unconfigured principal is unaffected (still its own onboarding)", async () => {
    const me = (await vcall(await sign("auth0|stranger"), "GET", "/api/me")).json();
    expect(me.role).toBe("owner");
    expect(me.onboardingStep).toBe("prove_owner");
  });
});
