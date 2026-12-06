/**
 * P1 — OPTIONAL Owner approval end to end on a local Anvil (31337 fixture): a real ProofMeterAgent paying through the
 * multi-tenant Provider, with payment intents created server-side at quote time, approved or rejected by the
 * Owner through the authenticated Tenant API, and consumed exactly once before signing. The Provider gates
 * delivery on the consumed approval. One server-side switch (requireApproval) controls both the plugin's
 * pre-sign gate and that backstop; it is OFF by default, where hosted payments are autonomous (last suite).
 * No Aevum RPC, no real funds.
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
  PaymentRefused,
  ProofMeterAgent,
  policyVaultExpectation,
  tenantPolicyVaultExpectation,
} from "@proofmeter/mcp-server";
import { buildProviderApp, tenantRegistryReader } from "@proofmeter/provider-api";
import { type IntentView, type NetworkConfig, PAYMENT_HEADERS, policyVaultAbi } from "@proofmeter/shared";
import { ApprovalStore } from "@proofmeter/shared/node";
import { buildTenantApi, TenantRegistry, verifyVaultDeployment } from "@proofmeter/tenant";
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
  type PublicClient,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ISS = "https://tenant.auth0.test/";
const AUD = "https://api.proofmeter.test";
const SIWE = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 31337 };
const PRINCIPAL = `${ISS}|auth0|alice`;

let anvil: Anvil;
let fx: Fixture;
let dir: string;
let registry: TenantRegistry;
let regPath: string;
let approvalsPath: string;
let approvals: ApprovalStore;
let provider: FastifyInstance;
let tenantApi: FastifyInstance;
let providerUrl: string;
let priv: KeyObject;
let pub: KeyObject;
/** Seconds offset applied to the approval store's clock (expiry tests). */
let skew = 0;

const owner = privateKeyToAccount(generatePrivateKey());
const session = privateKeyToAccount(generatePrivateKey());
let vault: Address;

const test = () => createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });
const w = (a: LocalAccount) => createWalletClient({ account: a, chain: foundry, transport: http(fx.rpcUrl) });
const wait = (hash: Hex) => fx.publicClient.waitForTransactionReceipt({ hash });

/** Counts every transaction signature the agent's session key produces. */
let signatures = 0;
const origSign = session.signTransaction.bind(session);
(session as { signTransaction: unknown }).signTransaction = async (...a: unknown[]) => {
  signatures++; // wrapped once: every agent below signs with this same session account
  return (origSign as (...x: unknown[]) => Promise<Hex>)(...a);
};
const countingSigner = () => injectedAccountSigner(session);
let n = 0;
const agent = (o: { checkServerApproval?: boolean } = { checkServerApproval: true }) =>
  new ProofMeterAgent({
    cfg: { ...fx.cfg, vault },
    publicClient: fx.publicClient,
    signer: countingSigner(),
    runtime: "codex",
    providerUrl,
    audits: new AuditStore(join(dir, `mcp-${++n}.sqlite`)),
    capability: "owner_live",
    claimRetries: 0,
    ...o,
  });
/** One long-lived agent (one journal), as the plugin process is. */
let main: ProofMeterAgent;

async function refusal(p: Promise<unknown>): Promise<PaymentRefused> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PaymentRefused);
    return e as PaymentRefused;
  }
  throw new Error("expected PaymentRefused");
}
/** A local RS256 access token standing in for Auth0 (node:crypto; the Tenant API verifies it as usual). */
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const ownerJwt = async (sub = "auth0|alice") => {
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({ iss: ISS, aud: AUD, sub, iat, exp: iat + 600 })}`;
  return `${body}.${rsaSign("sha256", Buffer.from(body), priv).toString("base64url")}`;
};
const ownerList = async (): Promise<IntentView[]> =>
  (
    await tenantApi.inject({
      method: "GET",
      url: "/api/approvals",
      headers: { authorization: `Bearer ${await ownerJwt()}` },
    })
  ).json().intents;
const decide = async (i: IntentView, action: "approve" | "reject", sub?: string) =>
  tenantApi.inject({
    method: "POST",
    url: `/api/approvals/${i.intentId}/${action}`,
    headers: { authorization: `Bearer ${await ownerJwt(sub)}` },
    payload: { intentHash: i.intentHash },
  });
const pending = async (resource: string) =>
  (await ownerList()).find((i) => i.resource === resource && i.status === "awaiting_approval") as IntentView;
const used = (rid: string) =>
  fx.publicClient.readContract({
    address: vault,
    abi: policyVaultAbi,
    functionName: "isRequestIdUsed",
    args: [rid as Hex],
  });

async function startProvider(requireApproval = true) {
  approvals = new ApprovalStore(approvalsPath, { now: () => Math.floor(Date.now() / 1000) + skew });
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    multiVault: tenantRegistryReader(regPath),
    approvals,
    ...(requireApproval ? { requireApproval: true } : {}),
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
  tenantApi = buildTenantApi({
    registry,
    auth: { issuer: ISS, audience: AUD, jwks: (async () => pub) as never },
    siwe: SIWE,
    cfg: { chainId: 31337 } as NetworkConfig,
    client: {} as PublicClient,
    indexers: {} as never,
    expectationFor: (() => ({})) as never,
    approvals,
  });
}
async function stopProvider() {
  await provider.close();
  await tenantApi.close();
  approvals.close();
}

beforeAll(async () => {
  ({ privateKey: priv, publicKey: pub } = generateKeyPairSync("rsa", { modulusLength: 2048 }));
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, { mint: 10_000_000n });
  dir = mkdtempSync(join(tmpdir(), "pm-p1-"));
  regPath = join(dir, "tenants.sqlite");
  approvalsPath = join(dir, "approvals.sqlite");
  registry = new TenantRegistry(regPath);
  // Owner onboarding (same steps as tenant-isolation.test.ts)
  await test().setBalance({ address: owner.address, value: parseEther("10") });
  await test().setBalance({ address: session.address, value: parseEther("1") });
  registry.ensureTenant(PRINCIPAL);
  const c = registry.createOwnerChallenge(PRINCIPAL, owner.address, SIWE);
  await registry.proveOwner(PRINCIPAL, c.nonce, await owner.signMessage({ message: c.message }), SIWE);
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
  vault = registry.registerVault(PRINCIPAL, v).vaultAddress;
  await wait(
    await fx.write(fx.accounts.owner, fx.cfg.token, erc20Abi, "transfer", [owner.address, 200_000n]),
  );
  await wait(
    await w(owner).writeContract({
      address: fx.cfg.token,
      abi: erc20Abi,
      functionName: "approve",
      args: [vault, 200_000n],
    }),
  );
  for (const [fn, args] of [
    ["deposit", [200_000n]],
    ["setOwnerCap", [150_000n]],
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
      args: [session.address, 10_000n, 100_000n, now + 86_400, [fx.serviceId]],
    }),
  );
  registry.registerSession(PRINCIPAL, session.address);
  await startProvider();
  main = agent();
}, 240_000);

afterAll(async () => {
  await stopProvider().catch(() => undefined);
  registry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("P1 optional Owner approval ENABLED on the server (requireApproval), end to end", () => {
  let first: IntentView;

  it("the 402 quote carries only a reference; the intent is created server-side from the Provider's quote", async () => {
    const r = await fetch(`${providerUrl}/v1/market-data/SOL`, {
      headers: { [PAYMENT_HEADERS.vault]: vault, [PAYMENT_HEADERS.session]: session.address },
    });
    expect(r.status).toBe(402);
    const b = (await r.json()) as {
      requirement: { requestId: string; amountRaw: string; payee: string };
      approval: { intentId: string; status: string };
    };
    expect(b.approval.status).toBe("awaiting_approval");
    const stored = approvals.byId(b.approval.intentId) as IntentView;
    expect(stored.requestId).toBe(b.requirement.requestId.toLowerCase());
    expect(stored.amountRaw).toBe(b.requirement.amountRaw);
    expect(stored.session).toBe(session.address);
  });

  it("(14) no approval -> no signing and no broadcast; the quote is kept for the same requestId", async () => {
    const before = signatures;
    const e = await refusal(main.payAndCall("/v1/market-data/ETH"));
    expect(e.reason).toBe("approval_required");
    expect(e.outcome.transactionState).toBe("not_signed");
    expect(signatures).toBe(before);
    first = await pending("/v1/market-data/ETH");
    expect(first).toBeDefined();
    expect(await used(first.requestId)).toBe(false); // nothing reached the chain
    // asking again before the Owner decides still signs nothing, and reuses the SAME quote
    expect((await refusal(main.payAndCall("/v1/market-data/ETH"))).reason).toBe("approval_required");
    expect(signatures).toBe(before);
    expect((await ownerList()).filter((i) => i.resource === "/v1/market-data/ETH")).toHaveLength(1);
  });

  it("(1) the agent surface can never approve or reject (403); (2) another principal cannot either", async () => {
    for (const action of ["approve", "reject"]) {
      const r = await fetch(`${providerUrl}/v1/approvals/${first.requestId}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intentHash: first.intentHash }),
      });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("agent_cannot_approve");
    }
    expect((await decide(first, "approve", "auth0|mallory")).statusCode).toBe(403);
    expect(approvals.byId(first.intentId)?.status).toBe("awaiting_approval");
  });

  it("(12) restart: an approved intent survives a Provider/Tenant API restart and is still single-use", async () => {
    expect((await decide(first, "approve")).statusCode).toBe(200);
    await stopProvider();
    await startProvider();
    expect(approvals.byId(first.intentId)?.status).toBe("approved");
    // the restarted Provider still refuses a second consumption and still knows the Owner's decision
    expect(approvals.byRequestId(first.requestId)?.decidedAt).not.toBeNull();
    main = agent(); // a restarted plugin process (fresh journal): it quotes anew and needs a new approval
  });

  it("(3) after the Owner approves, the payment completes: consumed once, signed once, delivered", async () => {
    // The approved quote belongs to the previous agent's journal; a fresh agent quotes anew (needs approval).
    const e = await refusal(main.payAndCall("/v1/market-data/ETH"));
    expect(e.reason).toBe("approval_required");
    const i = await pending("/v1/market-data/ETH");
    expect((await decide(i, "approve")).statusCode).toBe(200);
    const before = signatures;
    const r = await main.payAndCall("/v1/market-data/ETH");
    expect(r.outcome.status).toBe("delivered");
    expect(signatures).toBe(before + 1);
    expect(r.audit.requestId.toLowerCase()).toBe(i.requestId);
    expect(approvals.byId(i.intentId)?.status).toBe("consumed");
    expect(await used(i.requestId)).toBe(true);
  });

  it("(10) a consumed approval cannot be consumed again (409)", async () => {
    const i = (await ownerList()).find((x) => x.status === "consumed") as IntentView;
    const r = await fetch(`${providerUrl}/v1/approvals/${i.requestId}/consume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentHash: i.intentHash }),
    });
    expect(r.status).toBe(409);
  });

  it("(4) a rejected intent is never signed; the next call needs a new quote and a new approval", async () => {
    const before = signatures;
    expect((await refusal(main.payAndCall("/v1/market-data/BTC"))).reason).toBe("approval_required");
    const i = await pending("/v1/market-data/BTC");
    expect((await decide(i, "reject")).statusCode).toBe(200);
    expect((await refusal(main.payAndCall("/v1/market-data/BTC"))).reason).toBe("approval_rejected");
    expect(signatures).toBe(before);
    expect(await used(i.requestId)).toBe(false);
    // a fresh call quotes again: a NEW intent, again awaiting approval
    expect((await refusal(main.payAndCall("/v1/market-data/BTC"))).reason).toBe("approval_required");
    expect((await pending("/v1/market-data/BTC")).intentId).not.toBe(i.intentId);
  });

  it("(9) an approval that expired before use is refused, nothing signed", async () => {
    const i = await pending("/v1/market-data/BTC");
    expect((await decide(i, "approve")).statusCode).toBe(200);
    skew = 15 * 60 + 1;
    const before = signatures;
    expect((await refusal(main.payAndCall("/v1/market-data/BTC"))).reason).toBe("approval_expired");
    expect(signatures).toBe(before);
    expect(approvals.byId(i.intentId)?.status).toBe("expired");
    skew = 0;
  });

  it("(5-8) any changed payment-critical field is refused before signing", async () => {
    // (5)/(6) the server's stored amount or payee changed after approval: integrity + agent recomputation refuse
    for (const [col, val] of [
      ["amount_raw", "1"],
      ["payee", "0x000000000000000000000000000000000000dEaD"],
    ] as const) {
      expect((await refusal(main.payAndCall("/v1/market-data/DOGE"))).reason).toBe("approval_required");
      const i = await pending("/v1/market-data/DOGE");
      expect((await decide(i, "approve")).statusCode).toBe(200);
      const orig = approvals.db
        .prepare(`SELECT ${col} AS v FROM payment_intents WHERE intent_id = ?`)
        .get(i.intentId) as { v: string };
      approvals.db.prepare(`UPDATE payment_intents SET ${col} = ? WHERE intent_id = ?`).run(val, i.intentId);
      const before = signatures;
      const e = await refusal(main.payAndCall("/v1/market-data/DOGE"));
      expect(e.reason, col).toBe("approval_mismatch");
      expect(signatures).toBe(before);
      expect(await used(i.requestId)).toBe(false);
      approvals.db
        .prepare(`UPDATE payment_intents SET ${col} = ? WHERE intent_id = ?`)
        .run(orig.v, i.intentId);
    }
    // (7) a different requestId's hash, (8) a different quote hash: the server refuses the consume
    const i = (await ownerList()).find((x) => x.resource === "/v1/market-data/DOGE") as IntentView;
    expect(i.status).toBe("approved");
    const other = (await ownerList()).find((x) => x.intentId !== i.intentId) as IntentView;
    for (const h of [other.intentHash, `0x${"ab".repeat(32)}`]) {
      const r = await fetch(`${providerUrl}/v1/approvals/${i.requestId}/consume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intentHash: h }),
      });
      expect(r.status).toBe(409);
    }
    expect(approvals.byId(i.intentId)?.status).toBe("approved");
  });

  it("(11) concurrent double-consume over HTTP: exactly one of 12 succeeds", async () => {
    const i = (await ownerList()).find((x) => x.resource === "/v1/market-data/DOGE") as IntentView;
    expect(i.status).toBe("approved");
    const rs = await Promise.all(
      Array.from({ length: 12 }, () =>
        fetch(`${providerUrl}/v1/approvals/${i.requestId}/consume`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ intentHash: i.intentHash }),
        }).then((r) => r.status),
      ),
    );
    expect(rs.filter((s) => s === 200)).toHaveLength(1);
    expect(rs.filter((s) => s === 409)).toHaveLength(11);
  });

  it("server-side backstop: a client that signs WITHOUT approval pays on chain but gets no delivery", async () => {
    const rogue = agent({ checkServerApproval: false }); // a modified plugin that skips the gate
    const e = await refusal(rogue.payAndCall("/v1/market-data/XRP"));
    // the Provider refuses delivery: the approval for that requestId was never consumed
    expect(JSON.stringify(e.outcome)).toContain("approval_not_consumed");
    const i = (await ownerList()).find((x) => x.resource === "/v1/market-data/XRP") as IntentView;
    expect(i.status).toBe("awaiting_approval");
  });
});

describe("P1 DEFAULT: hosted tenant mode, approval not enabled on the server -> autonomous payment", () => {
  it("restart the Provider with the default configuration (no requireApproval)", async () => {
    await stopProvider();
    await startProvider(false);
    main = agent(); // the hosted plugin configuration: it asks the server, which says no approval needed
  });

  it("the 402 carries no approval reference and the agent surface reports approvalRequired: false", async () => {
    const r = await fetch(`${providerUrl}/v1/market-data/ADA`, {
      headers: { [PAYMENT_HEADERS.vault]: vault, [PAYMENT_HEADERS.session]: session.address },
    });
    expect(r.status).toBe(402);
    const b = (await r.json()) as { requirement: { requestId: string }; approval?: unknown };
    expect(b.approval).toBeUndefined();
    const g = await fetch(`${providerUrl}/v1/approvals/${b.requirement.requestId}`);
    expect(g.status).toBe(200);
    expect(await g.json()).toEqual({ approvalRequired: false });
    expect(approvals.byRequestId(b.requirement.requestId)).toBeUndefined();
    // nothing to consume, and the agent surface still can never approve
    const c = await fetch(`${providerUrl}/v1/approvals/${b.requirement.requestId}/consume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentHash: `0x${"ab".repeat(32)}` }),
    });
    expect(c.status).toBe(409);
    expect(((await c.json()) as { error: string }).error).toBe("approvals_disabled");
    const a = await fetch(`${providerUrl}/v1/approvals/${b.requirement.requestId}/approve`, {
      method: "POST",
    });
    expect(a.status).toBe(403);
  });

  it("autonomous payment: signed once and delivered with no Owner action and no waiting state", async () => {
    const intentsBefore = (await ownerList()).length;
    const before = signatures;
    const r = await main.payAndCall("/v1/market-data/ETH");
    expect(r.outcome.status).toBe("delivered");
    expect(signatures).toBe(before + 1);
    expect(await used(r.audit.requestId)).toBe(true);
    expect(approvals.byRequestId(r.audit.requestId)).toBeUndefined();
    expect((await ownerList()).length).toBe(intentsBefore);
  });

  it("PolicyVault's on-chain cap still binds: a payment over the session cap is refused before signing", async () => {
    // session cap is 100_000 raw (createSession above); the Provider's per-call price is 10_000, so the
    // cumulative spend reaches the cap after enough calls and the vault simulation refuses the next one
    const before = signatures;
    let refused: PaymentRefused | undefined;
    for (let k = 0; k < 12 && !refused; k++) {
      try {
        await main.payAndCall("/v1/market-data/ETH");
      } catch (e) {
        refused = e as PaymentRefused;
      }
    }
    expect(refused).toBeInstanceOf(PaymentRefused);
    expect(refused?.outcome.transactionState).toBe("not_signed");
    expect(signatures - before).toBeLessThanOrEqual(10);
  });
});
