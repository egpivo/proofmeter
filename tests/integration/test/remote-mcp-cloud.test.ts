/**
 * Read-only remote MCP of the cloud backend (apps/cloud-backend/src/remote-mcp), end to end on a local Anvil:
 * two tenants (alice, bob) onboarded through the real TenantRegistry, each with a vault and a session; one
 * real local payment for alice; the backend's per-vault EventIndexer synced; Auth0 replaced by a local RS256
 * key set. No Aevum RPC, no real funds, no deployment.
 */
import { generateKeyPairSync, type KeyObject, sign as rsaSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AEVUM_POLICY_VAULT_INPUTS,
  AuditStore,
  injectedAccountSigner,
  ProofMeterAgent,
  policyVaultExpectation,
  tenantPolicyVaultExpectation,
} from "@proofmeter/mcp-server";
import { buildProviderApp, tenantRegistryReader } from "@proofmeter/provider-api";
import { policyVaultAbi } from "@proofmeter/shared";
import { TenantRegistry, VaultIndexers, verifyVaultDeployment } from "@proofmeter/tenant";
import { type Anvil, artifact, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import {
  type Address,
  createTestClient,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
  type LocalAccount,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRemoteMcp, remoteMcpEnv } from "../../../apps/cloud-backend/src/remote-mcp/handler.js";

const ISS = "https://tenant.auth0.test/";
const MCP_URL = "https://backend.proofmeter.test/mcp";
const CLAUDE = "claude-client-id";
const SIWE = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 31337 };

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let registry: TenantRegistry;
let indexers: VaultIndexers;
let provider: FastifyInstance;
let priv: KeyObject;
let pub: KeyObject;
let mcp: ReturnType<typeof createRemoteMcp>;
const T: Record<string, { owner: LocalAccount; session: LocalAccount; vault: Address }> = {};

const w = (a: LocalAccount) => createWalletClient({ account: a, chain: foundry, transport: http(fx.rpcUrl) });
const wait = (hash: Hex) => fx.publicClient.waitForTransactionReceipt({ hash });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(claims: Record<string, unknown>, key = priv) {
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({
    iss: ISS,
    aud: MCP_URL,
    sub: "auth0|alice",
    azp: CLAUDE,
    scope: "openid proofmeter.read",
    iat,
    exp: iat + 600,
    ...claims,
  })}`;
  return `${body}.${rsaSign("sha256", Buffer.from(body), key).toString("base64url")}`;
}

let rpcId = 0;
async function post(body: unknown, token?: string, extra: Record<string, string> = {}) {
  const r = await mcp.handle(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extra,
      },
      body: JSON.stringify(body),
    }),
  );
  const text = await r.text();
  return { status: r.status, headers: r.headers, json: text ? JSON.parse(text) : undefined };
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) =>
  post({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, token);
const toolJson = (r: { json: { result: { content: Array<{ text: string }> } } }) =>
  JSON.parse(r.json.result.content[0]?.text as string);

async function onboard(name: string) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const session = privateKeyToAccount(generatePrivateKey());
  const P = `${ISS}|auth0|${name}`;
  const test = createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });
  await test.setBalance({ address: owner.address, value: parseEther("10") });
  await test.setBalance({ address: session.address, value: parseEther("1") });
  registry.ensureTenant(P);
  const c = registry.createOwnerChallenge(P, owner.address, SIWE);
  await registry.proveOwner(P, c.nonce, await owner.signMessage({ message: c.message }), SIWE);
  const pv = artifact("PolicyVault.sol", "PolicyVault");
  const r = await wait(
    await w(owner).deployContract({
      abi: pv.abi,
      bytecode: pv.bytecode,
      args: [fx.cfg.token, fx.cfg.registry],
    }),
  );
  const v = await verifyVaultDeployment(fx.publicClient, {
    chainId: 31337,
    owner: owner.address,
    deployTx: r.transactionHash,
    expectationFor: (x) =>
      policyVaultExpectation(
        {
          ...AEVUM_POLICY_VAULT_INPUTS,
          chainId: 31337,
          token: fx.cfg.token,
          registry: fx.cfg.registry,
          ...x,
        },
        tenantPolicyVaultExpectation(x),
      ),
    finality: { tags: [], confirmations: 1 },
  });
  const vault = registry.registerVault(P, v).vaultAddress;
  await wait(
    await fx.write(fx.accounts.owner, fx.cfg.token, erc20Abi, "transfer", [owner.address, 100_000n]),
  );
  await wait(
    await w(owner).writeContract({
      address: fx.cfg.token,
      abi: erc20Abi,
      functionName: "approve",
      args: [vault, 100_000n],
    }),
  );
  for (const [fn, args] of [
    ["deposit", [100_000n]],
    ["setOwnerCap", [100_000n]],
    ["setVelocity", [1_000_000n, 3600n]],
  ] as const)
    await wait(
      await w(owner).writeContract({
        address: vault,
        abi: policyVaultAbi,
        functionName: fn,
        args: args as never,
      }),
    );
  const now = Number((await fx.publicClient.getBlock()).timestamp);
  await wait(
    await w(owner).writeContract({
      address: vault,
      abi: policyVaultAbi,
      functionName: "createSession",
      args: [session.address, 10_000n, 50_000n, now + 86_400, [fx.serviceId]],
    }),
  );
  registry.registerSession(P, session.address);
  T[name] = { owner, session, vault };
}

beforeAll(async () => {
  ({ privateKey: priv, publicKey: pub } = generateKeyPairSync("rsa", { modulusLength: 2048 }));
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, { mint: 10_000_000n });
  dir = mkdtempSync(join(tmpdir(), "pm-remote-cf-"));
  const regPath = join(dir, "tenants.sqlite");
  registry = new TenantRegistry(regPath);
  await onboard("alice");
  await onboard("bob");
  registry.ensureTenant(`${ISS}|auth0|carol`); // a tenant with no vault

  // one real local payment for alice through the multi-tenant Provider (no approval: the default)
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    multiVault: tenantRegistryReader(regPath),
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  const a = T.alice as { session: LocalAccount; vault: Address };
  const agent = new ProofMeterAgent({
    cfg: { ...fx.cfg, vault: a.vault },
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(a.session),
    runtime: "codex",
    providerUrl: `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`,
    audits: new AuditStore(join(dir, "mcp.sqlite")),
    capability: "owner_live",
    claimRetries: 0,
  });
  expect((await agent.payAndCall("/v1/market-data/ETH")).outcome.status).toBe("delivered");

  indexers = new VaultIndexers({
    dir: join(dir, "index"),
    cfg: fx.cfg,
    client: fx.publicClient,
    indexer: { confirmations: 6n }, // the backend's setting
  });
  await createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) }).mine({ blocks: 8 });
  const vaults = ["alice", "bob"].map((n) => registry.vaultForPrincipal(`${ISS}|auth0|${n}`));
  const r = await indexers.syncAll(vaults);
  for (const s of Object.values(r)) expect(s).not.toMatch(/^error/);

  const env = remoteMcpEnv({ MCP_PUBLIC_URL: MCP_URL, MCP_OAUTH_CLIENT_IDS: CLAUDE });
  mcp = createRemoteMcp({
    ...(env as NonNullable<typeof env>),
    issuer: ISS,
    jwks: (async () => pub) as never,
    registry,
    indexers,
    client: fx.publicClient,
    allowedOrigins: [],
  });
}, 300_000);

afterAll(async () => {
  await provider?.close();
  indexers?.closeAll();
  registry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("remote MCP (cloud backend): read-only, Auth0-bound, tenant-isolated", () => {
  it("RFC 9728 metadata names the resource, the Auth0 issuer and the read scope", async () => {
    expect(mcp.metadataPath).toBe("/.well-known/oauth-protected-resource/mcp");
    const r = await mcp.handle(new Request(`https://backend.proofmeter.test${mcp.metadataPath}`));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      resource: MCP_URL,
      authorization_servers: [ISS],
      scopes_supported: ["proofmeter.read"],
      bearer_methods_supported: ["header"],
    });
  });

  it("exposes exactly list_services, get_budget, get_receipts (no payment or signing tool)", async () => {
    const r = await post({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list", params: {} }, jwt({}));
    expect(r.status).toBe(200);
    const names = (r.json.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(names).toEqual(["get_budget", "get_receipts", "list_services"]);
    const pay = await call(jwt({}), "pay_and_call", { resource: "/v1/market-data/ETH" });
    expect(JSON.stringify(pay.json)).toMatch(/not found|Tool pay_and_call/i);
  });

  it("alice's token reads alice's session and receipts only", async () => {
    const a = T.alice as { session: LocalAccount; vault: Address };
    const budget = toolJson(await call(jwt({}), "get_budget"));
    expect(budget.session.address).toBe(a.session.address);
    expect(budget.session.sessionSpentRaw).toBe("10000");
    expect(budget).not.toHaveProperty("vaultBalanceRaw");
    expect(budget).not.toHaveProperty("ownerCapRaw");
    const rec = toolJson(await call(jwt({}), "get_receipts", { limit: 5 }));
    expect(rec.session).toBe(a.session.address);
    expect(rec.count).toBe(1);
    expect(rec.receipts[0].amountRaw).toBe("10000");
    const svc = toolJson(await call(jwt({}), "list_services"));
    expect(svc.services.map((s: { serviceId: string }) => s.serviceId.toLowerCase())).toContain(
      fx.serviceId.toLowerCase(),
    );
  });

  it("cross-tenant: bob's token sees only bob (no alice receipt); arguments cannot pick another session", async () => {
    const b = T.bob as { session: LocalAccount };
    const bob = jwt({ sub: "auth0|bob" });
    const budget = toolJson(await call(bob, "get_budget"));
    expect(budget.session.address).toBe(b.session.address);
    expect(budget.session.sessionSpentRaw).toBe("0");
    const rec = toolJson(await call(bob, "get_receipts"));
    expect(rec.count).toBe(0);
    // strict schemas: a session/vault argument is rejected, never honoured
    const r = await call(bob, "get_receipts", {
      session: (T.alice as { session: LocalAccount }).session.address,
    });
    expect(JSON.stringify(r.json)).toMatch(/invalid|unrecognized/i);
    expect(JSON.stringify(r.json)).not.toContain("10000");
  });

  it("unauthenticated and invalid tokens are refused with a 401 challenge", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    const none = await post(list);
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://backend.proofmeter.test/.well-known/oauth-protected-resource/mcp"',
    );
    expect(none.headers.get("www-authenticate")).toContain('scope="proofmeter.read"');
    const bad = await post(list, jwt({ azp: "x" }));
    expect(bad.headers.get("www-authenticate")).toMatch(/error="invalid_token".*scope="proofmeter.read"/);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const [label, tok] of [
      ["bad signature", jwt({}, other)],
      ["wrong audience (Dashboard API)", jwt({ aud: "https://api.proofmeter.test" })],
      ["wrong issuer", jwt({ iss: "https://evil.auth0.test/" })],
      ["unlisted client", jwt({ azp: "some-other-client" })],
      ["no client", jwt({ azp: undefined })],
      ["lifetime > 900 s", jwt({ exp: Math.floor(Date.now() / 1000) + 3600 })],
      [
        "expired",
        jwt({ iat: Math.floor(Date.now() / 1000) - 1000, exp: Math.floor(Date.now() / 1000) - 400 }),
      ],
      ["not a JWT", "abc"],
    ] as const)
      expect((await post(list, tok)).status, label).toBe(401);
    const noScope = await post(list, jwt({ scope: "openid" }));
    expect(noScope.status).toBe(403);
    expect(noScope.json).toEqual({ error: "insufficient_scope" });
  });

  it("a principal without a tenant, vault or active session is refused (403)", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    expect((await post(list, jwt({ sub: "auth0|mallory" }))).json).toEqual({ error: "no_tenant" });
    expect((await post(list, jwt({ sub: "auth0|carol" }))).json).toEqual({ error: "no_tenant" });
    registry.revokeSession(`${ISS}|auth0|bob`, (T.bob as { session: LocalAccount }).session.address);
    const r = await post(list, jwt({ sub: "auth0|bob" }));
    expect(r).toMatchObject({ status: 403, json: { error: "no_active_session" } });
  });

  it("transport hygiene: wrong host, browser Origin, GET, wrong content type, oversized body", async () => {
    const tok = jwt({});
    const r1 = await mcp.handle(
      new Request("https://evil.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(r1.status).toBe(403);
    expect((await post({}, tok, { origin: "https://evil.test" })).status).toBe(403);
    expect((await mcp.handle(new Request(MCP_URL))).status).toBe(405);
    const r4 = await mcp.handle(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "content-type": "text/plain", authorization: `Bearer ${tok}` },
        body: "{}",
      }),
    );
    expect(r4.status).toBe(415);
    expect((await post({ pad: "x".repeat(70_000) }, tok)).status).toBe(413);
  });

  it("deployment variables: off unless both set; https and no query required", () => {
    expect(remoteMcpEnv({})).toBeUndefined();
    expect(() => remoteMcpEnv({ MCP_PUBLIC_URL: MCP_URL })).toThrow(/set together/);
    expect(() => remoteMcpEnv({ MCP_OAUTH_CLIENT_IDS: CLAUDE })).toThrow(/set together/);
    expect(() => remoteMcpEnv({ MCP_PUBLIC_URL: "http://x.test/mcp", MCP_OAUTH_CLIENT_IDS: CLAUDE })).toThrow(
      /https/,
    );
    expect(() => remoteMcpEnv({ MCP_PUBLIC_URL: `${MCP_URL}?a=1`, MCP_OAUTH_CLIENT_IDS: CLAUDE })).toThrow(
      /query/,
    );
    expect(() => remoteMcpEnv({ MCP_PUBLIC_URL: MCP_URL, MCP_OAUTH_CLIENT_IDS: " , " })).toThrow(/empty/);
  });

  it("rate limits reuse the backend limiter: per principal, and per IP for failed authentications only", async () => {
    const env = remoteMcpEnv({ MCP_PUBLIC_URL: MCP_URL, MCP_OAUTH_CLIENT_IDS: CLAUDE });
    const limited = createRemoteMcp({
      ...(env as NonNullable<typeof env>),
      issuer: ISS,
      jwks: (async () => pub) as never,
      registry,
      indexers,
      client: fx.publicClient,
      allowedOrigins: [],
      limits: { perPrincipal: 2, authFailuresPerIp: 2 },
    });
    const req = (tok: string | undefined, ip: string) =>
      limited.handle(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "x-forwarded-for": ip,
            ...(tok ? { authorization: `Bearer ${tok}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
    const a = jwt({});
    expect((await req(a, "1.1.1.1")).status).toBe(200);
    expect((await req(a, "1.1.1.1")).status).toBe(200);
    const third = await req(a, "1.1.1.1");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toMatch(/^[0-9]+$/);
    // another principal behind the SAME egress IP is unaffected by alice's volume
    expect((await req(jwt({ sub: "auth0|bob2" }), "1.1.1.1")).status).toBe(403); // no tenant, but not throttled
    // failed authentications from one IP: 401, 401, then 429; a different IP is unaffected
    expect((await req(undefined, "6.6.6.6")).status).toBe(401);
    expect((await req(undefined, "6.6.6.6")).status).toBe(401);
    expect((await req(undefined, "6.6.6.6")).status).toBe(429);
    expect((await req(undefined, "7.7.7.7")).status).toBe(401);
  });
});
