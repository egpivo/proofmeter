/**
 * M5 + M8 — two independent tenants end to end on a local Anvil (31337 fixture, no Aevum RPC):
 * Tenant A (Owner A, Vault A, Codex session A) and Tenant B (Owner B, Vault B, Codex session B), real
 * ProofMeterAgent payments through the multi-vault Provider bound to the Tenant Registry.
 *
 * H2 per-tenant vault identity on chain 44005 is covered by tenant-h2.test.ts (M1); this chain is 31337,
 * where the signer policy (tx.to == configured vault) applies and the H2 boundary is not used.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { PAYMENT_HEADERS, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { TenantRegistry, verifyVaultDeployment } from "@proofmeter/tenant";
import { type Anvil, artifact, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import {
  type Address,
  createTestClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  type LocalAccount,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SIWE = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 31337 };
let anvil: Anvil;
let fx: Fixture;
let dir: string;
let registry: TenantRegistry;
let regPath: string;
let provider: FastifyInstance;
let providerUrl: string;

interface Tenant {
  principal: string;
  owner: LocalAccount;
  session: LocalAccount;
  vault: Address;
}
const mkTenant = (sub: string): Tenant => ({
  principal: `https://tenant.auth0.test/|${sub}`,
  owner: privateKeyToAccount(generatePrivateKey()),
  session: privateKeyToAccount(generatePrivateKey()),
  vault: "0x0000000000000000000000000000000000000000",
});
const A = mkTenant("auth0|alice");
const B = mkTenant("auth0|bob");

const test = () => createTestClient({ chain: foundry, mode: "anvil", transport: http(fx.rpcUrl) });
const w = (a: LocalAccount) => createWalletClient({ account: a, chain: foundry, transport: http(fx.rpcUrl) });
const wait = (hash: Hex) => fx.publicClient.waitForTransactionReceipt({ hash });
/** The provider's quote table, read directly (test only). */
const quotes = () => {
  const db = new DatabaseSync(join(dir, "provider.sqlite"), { readOnly: true });
  const rows = db.prepare("SELECT request_id, vault, session, status, tx_hash FROM quotes").all() as Array<{
    request_id: string;
    vault: string | null;
    session: string | null;
    status: string;
    tx_hash: string | null;
  }>;
  db.close();
  return rows;
};

const agentFor = (vault: Address, session: LocalAccount, name: string, fetchImpl?: typeof fetch) =>
  new ProofMeterAgent({
    cfg: { ...fx.cfg, vault },
    publicClient: fx.publicClient,
    signer: injectedAccountSigner(session),
    runtime: "codex",
    providerUrl,
    audits: new AuditStore(join(dir, `mcp-${name}.sqlite`)),
    capability: "owner_live",
    ...(fetchImpl ? { fetchImpl, claimRetries: 0 } : {}),
  });

async function refusal(p: Promise<unknown>): Promise<PaymentRefused> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PaymentRefused);
    return e as PaymentRefused;
  }
  throw new Error("expected PaymentRefused");
}

/** Onboards one tenant: Owner proof, own vault (verified), funding and policy, Codex session — all by the Owner. */
async function onboard(t: Tenant) {
  await test().setBalance({ address: t.owner.address, value: parseEther("10") });
  await test().setBalance({ address: t.session.address, value: parseEther("1") });
  registry.ensureTenant(t.principal);
  const c = registry.createOwnerChallenge(t.principal, t.owner.address, SIWE);
  await registry.proveOwner(t.principal, c.nonce, await t.owner.signMessage({ message: c.message }), SIWE);
  const pv = artifact("PolicyVault.sol", "PolicyVault");
  const r = await wait(
    await w(t.owner).deployContract({
      abi: pv.abi,
      bytecode: pv.bytecode,
      args: [fx.cfg.token, fx.cfg.registry],
    }),
  );
  const v = await verifyVaultDeployment(fx.publicClient, {
    chainId: 31337,
    owner: t.owner.address,
    deployTx: r.transactionHash,
    // same committed build; fixture token/registry/chain (production: tenantPolicyVaultExpectation)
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
    finality: { tags: [], confirmations: 1 }, // local fixture; production uses DEFAULT_FINALITY
  });
  t.vault = registry.registerVault(t.principal, v).vaultAddress;
  await wait(
    await fx.write(fx.accounts.owner, fx.cfg.token, erc20Abi, "transfer", [t.owner.address, 200_000n]),
  );
  await wait(
    await w(t.owner).writeContract({
      address: fx.cfg.token,
      abi: erc20Abi,
      functionName: "approve",
      args: [t.vault, 200_000n],
    }),
  );
  for (const [fn, args] of [
    ["deposit", [200_000n]],
    ["setOwnerCap", [150_000n]],
    ["setVelocity", [1_000_000n, 3600n]],
  ] as const)
    await wait(
      await w(t.owner).writeContract({
        address: t.vault,
        abi: policyVaultAbi,
        functionName: fn,
        args: args as never,
      }),
    );
  const now = Number((await fx.publicClient.getBlock()).timestamp);
  await wait(
    await w(t.owner).writeContract({
      address: t.vault,
      abi: policyVaultAbi,
      functionName: "createSession",
      args: [t.session.address, 10_000n, 100_000n, now + 86_400, [fx.serviceId]],
    }),
  );
  registry.registerSession(t.principal, t.session.address);
}

beforeAll(async () => {
  anvil = await startAnvil();
  fx = await deployFixture(anvil.rpcUrl, { mint: 10_000_000n });
  dir = mkdtempSync(join(tmpdir(), "pm-tenant-iso-"));
  regPath = join(dir, "tenants.sqlite");
  registry = new TenantRegistry(regPath);
  await onboard(A);
  await onboard(B);
  provider = buildProviderApp({
    cfg: fx.cfg,
    publicClient: fx.publicClient,
    serviceId: fx.serviceId,
    dbPath: join(dir, "provider.sqlite"),
    multiVault: tenantRegistryReader(regPath),
  });
  await provider.listen({ port: 0, host: "127.0.0.1" });
  providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
}, 240_000);

afterAll(async () => {
  await provider?.close();
  registry?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const quote = (vault: Address | undefined, session: Address | undefined) =>
  fetch(`${providerUrl}/v1/market-data/ETH`, {
    redirect: "manual",
    headers: {
      ...(vault ? { [PAYMENT_HEADERS.vault]: vault } : {}),
      ...(session ? { [PAYMENT_HEADERS.session]: session } : {}),
    },
  });

describe("M8 two independent tenants pay from their own vaults", () => {
  it("A and B each complete a real payment; each quote is bound to its own vault and session", async () => {
    for (const t of [A, B]) {
      const r = await agentFor(t.vault, t.session, `${t === A ? "a" : "b"}-main`).payAndCall(
        "/v1/market-data/ETH",
      );
      expect(r.audit.transactionHash).toMatch(/^0x/);
      expect(getAddress(r.audit.vault)).toBe(t.vault);
      const rc = await fx.publicClient.getTransactionReceipt({ hash: r.audit.transactionHash as Hex });
      expect(getAddress(rc.to as Address)).toBe(t.vault);
      expect(getAddress(rc.from)).toBe(t.session.address);
      const row = quotes().find((q) => q.tx_hash === r.audit.transactionHash.toLowerCase());
      expect(row).toMatchObject({
        status: "delivered",
        vault: t.vault.toLowerCase(),
        session: t.session.address.toLowerCase(),
      });
    }
    expect(A.vault).not.toBe(B.vault);
  });
});

describe("M5/M8 provider and cross-tenant refusals", () => {
  it("6. unregistered vault -> 403 unknown_vault and NO quote issued", async () => {
    const before = quotes().length;
    const r = await quote(fx.cfg.vault, fx.accounts.codex.address);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("unknown_vault");
    const agentErr = await refusal(
      agentFor(fx.cfg.vault, fx.accounts.codex as LocalAccount, "fixture").payAndCall("/v1/market-data/ETH"),
    );
    expect(agentErr.reason).toBe("expected_http_402");
    expect(quotes().length).toBe(before);
    expect((await quote(undefined, A.session.address)).status).toBe(400); // header required
  });
  it("4. A cannot use B's session (agent A's vault + session B) -> unknown_session, no quote", async () => {
    const before = quotes().length;
    const e = await refusal(
      agentFor(A.vault, B.session, "a-with-b-session").payAndCall("/v1/market-data/ETH"),
    );
    expect(e.reason).toBe("expected_http_402");
    expect((await quote(A.vault, B.session.address)).status).toBe(403);
    expect(quotes().length).toBe(before);
  });
  it("spoofed headers: vault B with session A -> unknown_session (a session only counts for its own vault)", async () => {
    const r = await quote(B.vault, A.session.address);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("unknown_session");
  });
  it("7/8. a quote for vault A cannot be settled by a payment to vault B (wrong destination)", async () => {
    const q = (await (await quote(A.vault, A.session.address)).json()) as {
      requirement: { requestId: Hex; amountRaw: string };
    };
    expect(q.requirement).toMatchObject({ vault: A.vault });
    // B's session pays B's own vault using A's requestId
    const h = await w(B.session).writeContract({
      address: B.vault,
      abi: policyVaultAbi,
      functionName: "pay",
      args: [
        fx.serviceId,
        q.requirement.requestId,
        BigInt(q.requirement.amountRaw),
        1,
        ZERO_ATTESTATION,
        "0x",
      ],
      gas: 600_000n,
    });
    expect((await wait(h)).status).toBe("success");
    const claim = await fetch(`${providerUrl}/v1/market-data/ETH`, {
      headers: { [PAYMENT_HEADERS.requestId]: q.requirement.requestId, [PAYMENT_HEADERS.txHash]: h },
    });
    expect(claim.status).toBe(402);
    const body = (await claim.json()) as { error: string; failedChecks: string[] };
    expect(body.error).toBe("payment_verification_failed");
    expect(body.failedChecks).toEqual(expect.arrayContaining(["tx_to_vault"]));
    expect(quotes().find((x) => x.request_id === q.requirement.requestId.toLowerCase())?.status).toBe(
      "issued",
    );
  });
  it("session binding: a payment to vault A by an UNREGISTERED second session of A is refused", async () => {
    const q = (await (await quote(A.vault, A.session.address)).json()) as {
      requirement: { requestId: Hex; amountRaw: string };
    };
    const rogue = privateKeyToAccount(generatePrivateKey());
    await test().setBalance({ address: rogue.address, value: parseEther("1") });
    const now = Number((await fx.publicClient.getBlock()).timestamp);
    await wait(
      await w(A.owner).writeContract({
        address: A.vault,
        abi: policyVaultAbi,
        functionName: "createSession",
        args: [rogue.address, 10_000n, 100_000n, now + 3600, [fx.serviceId]],
      }),
    );
    const h = await w(rogue).writeContract({
      address: A.vault,
      abi: policyVaultAbi,
      functionName: "pay",
      args: [
        fx.serviceId,
        q.requirement.requestId,
        BigInt(q.requirement.amountRaw),
        1,
        ZERO_ATTESTATION,
        "0x",
      ],
      gas: 600_000n,
    });
    expect((await wait(h)).status).toBe("success");
    const claim = await fetch(`${providerUrl}/v1/market-data/ETH`, {
      headers: { [PAYMENT_HEADERS.requestId]: q.requirement.requestId, [PAYMENT_HEADERS.txHash]: h },
    });
    expect(claim.status).toBe(402);
    expect((await claim.json()) as { failedChecks: string[] }).toMatchObject({
      failedChecks: ["session_binding"],
    });
  });
  it("10. recovery still works per tenant: a failed claim is held, then recover_payment delivers once", async () => {
    let failClaims = true;
    const flaky: typeof fetch = (input, init) => {
      const h = new Headers(init?.headers);
      if (failClaims && h.has(PAYMENT_HEADERS.txHash)) return Promise.reject(new TypeError("fetch failed"));
      return fetch(input, init);
    };
    const agent = agentFor(A.vault, A.session, "a-recovery", flaky);
    const e = await refusal(agent.payAndCall("/v1/market-data/BTC"));
    expect(e.txHash).toMatch(/^0x/);
    expect(e.requestId).toMatch(/^0x/);
    failClaims = false;
    const r = await agent.recoverPayment(e.requestId as string, e.txHash as string);
    expect(r.audit.transactionHash.toLowerCase()).toBe((e.txHash as string).toLowerCase());
    expect(getAddress(r.audit.vault)).toBe(A.vault);
    // exactly one payment for that requestId
    expect(quotes().filter((x) => x.request_id === (e.requestId as string).toLowerCase())).toHaveLength(1);
  });
  it("registry temporarily locked after payment: claim gets 503 (retryable), never a dispute; same claim delivers later", async () => {
    let lock: DatabaseSync | undefined;
    const claimStatuses: number[] = [];
    const locking: typeof fetch = async (input, init) => {
      const h = new Headers(init?.headers);
      if (h.has(PAYMENT_HEADERS.txHash) && !lock) {
        // the payment is on chain; now the tenant API holds the registry's write lock
        lock = new DatabaseSync(regPath);
        lock.exec("BEGIN EXCLUSIVE");
      }
      const r = await fetch(input, init);
      if (h.has(PAYMENT_HEADERS.txHash)) claimStatuses.push(r.status);
      return r;
    };
    const agent = agentFor(A.vault, A.session, "a-registry-locked", locking);
    const e = await refusal(agent.payAndCall("/v1/market-data/SOL"));
    expect(e.txHash).toMatch(/^0x/);
    expect(claimStatuses.length).toBeGreaterThan(0);
    expect(new Set(claimStatuses)).toEqual(new Set([503]));
    // the paid quote is still claimable (not refused, not delivered)
    expect(quotes().find((q) => q.request_id === (e.requestId as string).toLowerCase())?.status).not.toBe(
      "delivered",
    );
    lock?.exec("ROLLBACK");
    lock?.close();
    const r = await agent.recoverPayment(e.requestId as string, e.txHash as string);
    expect(r.audit.transactionHash.toLowerCase()).toBe((e.txHash as string).toLowerCase());
    expect(quotes().filter((x) => x.request_id === (e.requestId as string).toLowerCase())).toHaveLength(1);
  }, 90_000);
  it("9. revoked sessions cannot pay: registry revocation stops quotes; on-chain revocation stops signing", async () => {
    // on-chain revocation only (registry still lists it): the agent's simulation refuses before signing
    await wait(
      await w(B.owner).writeContract({
        address: B.vault,
        abi: policyVaultAbi,
        functionName: "revokeSession",
        args: [B.session.address],
      }),
    );
    const e1 = await refusal(agentFor(B.vault, B.session, "b-revoked").payAndCall("/v1/market-data/ETH"));
    expect(e1.transactionState).toBe("not_signed");
    // registry revocation: no quote is even issued
    registry.revokeSession(B.principal, B.session.address);
    expect((await quote(B.vault, B.session.address)).status).toBe(403);
  });
});
