// P1 — Owner approval routes of the Tenant API (no chain). A local RS256 key set stands in for Auth0.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkConfig } from "@proofmeter/shared";
import { ApprovalStore } from "@proofmeter/shared/node";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { type Address, getAddress, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTenantApi } from "../src/api.js";
import type { VaultIndexers } from "../src/indexers.js";
import { TenantRegistry } from "../src/registry.js";
import type { SiweConfig } from "../src/siwe.js";
import type { ExpectationFor } from "../src/vault-verify.js";
import { parseViewers } from "../src/viewers.js";

const ISS = "https://tenant.auth0.test/";
const AUD = "https://api.proofmeter.test";
const SIWE: SiweConfig = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 44005 };
const P = (u: string) => `${ISS}|auth0|${u}`;
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

let priv: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let jwks: JWTVerifyGetKey;
beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  priv = kp.privateKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" }] });
});
const jwt = (user: string) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISS)
    .setAudience(AUD)
    .setSubject(`auth0|${user}`)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(priv);

let dir: string;
let reg: TenantRegistry;
let store: ApprovalStore;
let app: FastifyInstance;
let t = 2_000_000_000;
async function proven(user: string, vault: Address) {
  const o = privateKeyToAccount(generatePrivateKey());
  reg.ensureTenant(P(user));
  const c = reg.createOwnerChallenge(P(user), o.address, SIWE);
  await reg.proveOwner(P(user), c.nonce, await o.signMessage({ message: c.message }), SIWE);
  reg.registerVault(P(user), {
    vaultAddress: vault,
    deployTx: H(Number.parseInt(vault.slice(-4), 16)),
    deployBlock: 5n,
    deployBlockHash: H(9),
    owner: o.address,
  });
}
const intent = (vault: Address, n: number) =>
  store.createForQuote({
    chainId: 44005,
    token: A(0xaa),
    vault,
    session: A(0x100 + n),
    serviceId: H(0x11),
    serviceVersion: 1,
    amountRaw: "10000",
    payee: A(0xbb),
    requestId: H(0x1000 + n),
    resource: "/v1/market-data/ETH",
    issuedAt: "2026-12-05T00:00:00.000Z",
  });
const call = async (user: string | undefined, method: "GET" | "POST", url: string, payload?: unknown) => {
  const r = await app.inject({
    method,
    url,
    headers: user ? { authorization: `Bearer ${await jwt(user)}` } : {},
    ...(payload ? { payload: payload as object } : {}),
  });
  return {
    status: r.statusCode,
    body: r.json() as Record<string, unknown> & { intent?: { status: string } },
  };
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pm-approvals-api-"));
  t = 2_000_000_000;
  reg = new TenantRegistry(join(dir, "t.sqlite"));
  store = new ApprovalStore(join(dir, "approvals.sqlite"), { now: () => t });
  await proven("alice", A(1));
  await proven("bob", A(2));
  reg.ensureTenant(P("carol")); // a tenant that never proved an Owner wallet
  app = buildTenantApi({
    registry: reg,
    auth: { issuer: ISS, audience: AUD, jwks },
    siwe: SIWE,
    cfg: { chainId: 44005 } as NetworkConfig,
    client: {} as PublicClient,
    indexers: {} as VaultIndexers,
    expectationFor: (() => ({})) as unknown as ExpectationFor,
    viewers: parseViewers(`${P("judge")}=${A(1)}`),
    approvals: store,
  });
});
afterEach(async () => {
  await app.close();
  store.close();
  reg.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("P1 Owner approval API", () => {
  it("(3) the Owner lists and approves their own intent", async () => {
    const i = intent(A(1), 1);
    const list = await call("alice", "GET", "/api/approvals");
    expect(list.status).toBe(200);
    expect((list.body.intents as Array<{ intentId: string }>).map((x) => x.intentId)).toEqual([i.intentId]);
    const r = await call("alice", "POST", `/api/approvals/${i.intentId}/approve`, {
      intentHash: i.intentHash,
    });
    expect(r.status).toBe(200);
    expect(r.body.intent?.status).toBe("approved");
    expect(store.byId(i.intentId)?.status).toBe("approved");
  });

  it("(4) the Owner rejects; a rejected intent cannot be approved afterwards", async () => {
    const i = intent(A(1), 1);
    const r = await call("alice", "POST", `/api/approvals/${i.intentId}/reject`, {
      intentHash: i.intentHash,
    });
    expect(r.body.intent?.status).toBe("rejected");
    const again = await call("alice", "POST", `/api/approvals/${i.intentId}/approve`, {
      intentHash: i.intentHash,
    });
    expect(again).toMatchObject({ status: 409, body: { error: "intent_already_decided" } });
  });

  it("(2) a non-Owner can never approve: other tenant, tenant without Owner proof, unknown principal, viewer", async () => {
    const i = intent(A(1), 1);
    const url = `/api/approvals/${i.intentId}/approve`;
    const p = { intentHash: i.intentHash };
    expect(await call("bob", "POST", url, p)).toMatchObject({
      status: 403,
      body: { error: "not_vault_owner" },
    });
    expect(await call("carol", "POST", url, p)).toMatchObject({
      status: 403,
      body: { error: "owner_not_proven" },
    });
    expect(await call("mallory", "POST", url, p)).toMatchObject({
      status: 403,
      body: { error: "not_vault_owner" },
    });
    expect(await call("judge", "POST", url, p)).toMatchObject({
      status: 403,
      body: { error: "viewer_read_only" },
    });
    expect((await call("judge", "GET", "/api/approvals")).status).toBe(403);
    expect(store.byId(i.intentId)?.status).toBe("awaiting_approval");
    // and bob's list never shows alice's intents
    expect((await call("bob", "GET", "/api/approvals")).body.intents).toEqual([]);
  });

  it("(1) no Auth0 Owner token -> 401 (an agent holds none); a bad token is refused too", async () => {
    const i = intent(A(1), 1);
    const url = `/api/approvals/${i.intentId}/approve`;
    expect((await call(undefined, "POST", url, { intentHash: i.intentHash })).status).toBe(401);
    const r = await app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${i.requestId}` }, // an agent's bearer reference is not a token
      payload: { intentHash: i.intentHash },
    });
    expect(r.statusCode).toBe(401);
    expect(store.byId(i.intentId)?.status).toBe("awaiting_approval");
  });

  it("(5-8) approving with any other intent's hash (changed amount, payee, requestId, quote) is refused", async () => {
    const i = intent(A(1), 1);
    const other = intent(A(1), 2); // different requestId/session/quote
    const r = await call("alice", "POST", `/api/approvals/${i.intentId}/approve`, {
      intentHash: other.intentHash,
    });
    expect(r).toMatchObject({ status: 409, body: { error: "intent_hash_mismatch" } });
    expect(store.byId(i.intentId)?.status).toBe("awaiting_approval");
  });

  it("(9) an expired intent cannot be approved", async () => {
    const i = intent(A(1), 1);
    t += 15 * 60;
    const r = await call("alice", "POST", `/api/approvals/${i.intentId}/approve`, {
      intentHash: i.intentHash,
    });
    expect(r).toMatchObject({ status: 409, body: { error: "intent_expired" } });
  });

  it("unknown intent -> 404; malformed hash -> 400", async () => {
    expect((await call("alice", "POST", "/api/approvals/nope/approve", { intentHash: H(1) })).status).toBe(
      404,
    );
    const i = intent(A(1), 1);
    expect(
      (await call("alice", "POST", `/api/approvals/${i.intentId}/approve`, { intentHash: "0x12" })).status,
    ).toBe(400);
  });
});
