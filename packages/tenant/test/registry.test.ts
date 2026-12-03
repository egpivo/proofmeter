// M2 — Tenant Registry, one-time SIWE Owner proof, deployment and session verification. Local Anvil only.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AEVUM_POLICY_VAULT_INPUTS,
  policyVaultExpectation,
  tenantPolicyVaultExpectation,
} from "@proofmeter/mcp-server";
import { chainFor, policyVaultAbi } from "@proofmeter/shared";
import { type Anvil, artifact, deployFixture, type Fixture, startAnvil } from "@proofmeter/testkit";
import {
  type Account,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  getAddress,
  type Hex,
  http,
  type LocalAccount,
  type PublicClient,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RegistryError, TenantRegistry } from "../src/registry.js";
import type { SiweConfig } from "../src/siwe.js";
import {
  type ExpectationFor,
  type FinalityPolicy,
  verifySessionOnChain,
  verifyVaultDeployment,
} from "../src/vault-verify.js";

/** Local Anvil only: one confirmation, no finality tag (production: DEFAULT_FINALITY). */
const TEST_FINALITY: FinalityPolicy = { tags: [], confirmations: 1 };

const SIWE: SiweConfig = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 44005 };
const PA = "https://tenant.auth0.test/|auth0|alice";
const PB = "https://tenant.auth0.test/|auth0|bob";
/** These proof-semantics tests reuse one registry; the outstanding-challenge cap is tested in challenge-limits. */
const MANY = { maxOutstanding: 1000 };
let dir: string;
let reg: TenantRegistry;
const ownerA = privateKeyToAccount(generatePrivateKey());
const ownerB = privateKeyToAccount(generatePrivateKey());
const code = async (e: Promise<unknown>) => {
  try {
    await e;
  } catch (x) {
    expect(x).toBeInstanceOf(RegistryError);
    return (x as RegistryError).code;
  }
  return "ok";
};
const prove = async (principal: string, acct: LocalAccount, cfg = SIWE) => {
  const c = reg.createOwnerChallenge(principal, acct.address, cfg, MANY);
  const sig = await acct.signMessage({ message: c.message });
  return { c, sig };
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-tenant-reg-"));
  reg = new TenantRegistry(join(dir, "tenants.sqlite"));
});
afterAll(() => {
  reg?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("M2 tenants: identity is iss|sub only", () => {
  it("ensureTenant is idempotent per principal and refuses non iss|sub identities (e.g. an email)", () => {
    const a1 = reg.ensureTenant(PA);
    expect(reg.ensureTenant(PA).tenantId).toBe(a1.tenantId);
    expect(reg.ensureTenant(PB).tenantId).not.toBe(a1.tenantId);
    for (const bad of ["alice@example.com", "|sub", "", "x".repeat(600)])
      expect(() => reg.ensureTenant(bad)).toThrow(RegistryError);
  });
  it("database is rollback-journal and 0640; a read-only handle cannot write", () => {
    const p = join(dir, "tenants.sqlite");
    expect((reg.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe(
      "delete",
    );
    expect(statSync(p).mode & 0o777).toBe(0o640);
    const ro = new TenantRegistry(p, { readOnly: true });
    expect(() => ro.ensureTenant("https://x/|y")).toThrow();
    ro.close();
  });
});

describe("M2 Owner wallet proof (SIWE / EIP-191, one-time)", () => {
  it("the message binds domain, URI, chain, nonce, expiry and the principal", () => {
    const { message } = reg.createOwnerChallenge(PA, ownerA.address, SIWE, MANY);
    expect(message).toMatch(/^proofmeter\.test wants you to sign in with your Ethereum account:\n0x/);
    expect(message).toContain("URI: https://proofmeter.test");
    expect(message).toContain("Chain ID: 44005");
    expect(message).toMatch(/Nonce: [0-9a-f]{32}/);
    expect(message).toMatch(/Expiration Time: \d{4}-/);
    expect(message).toMatch(/Request ID: pm-principal-[0-9a-f]{32}/);
    expect(message).toContain("does not authorize any transaction");
  });
  it("wrong signer -> signature_mismatch (challenge stays unusable by others)", async () => {
    const c = reg.createOwnerChallenge(PA, ownerA.address, SIWE, MANY);
    const sig = await ownerB.signMessage({ message: c.message });
    expect(await code(reg.proveOwner(PA, c.nonce, sig, SIWE))).toBe("signature_mismatch");
  });
  it("another principal cannot redeem A's challenge -> challenge_not_found", async () => {
    const { c, sig } = await prove(PA, ownerA);
    expect(await code(reg.proveOwner(PB, c.nonce, sig, SIWE))).toBe("challenge_not_found");
  });
  it("expired challenge -> challenge_expired", async () => {
    const { c, sig } = await prove(PA, ownerA);
    expect(await code(reg.proveOwner(PA, c.nonce, sig, SIWE, Math.floor(Date.now() / 1000) + 301))).toBe(
      "challenge_expired",
    );
  });
  it("server domain/URI/chain must match the stored challenge -> challenge_mismatch", async () => {
    for (const cfg of [
      { ...SIWE, domain: "evil.test" },
      { ...SIWE, uri: "https://evil.test" },
      { ...SIWE, chainId: 1 },
    ]) {
      const { c, sig } = await prove(PA, ownerA);
      expect(await code(reg.proveOwner(PA, c.nonce, sig, cfg))).toBe("challenge_mismatch");
    }
  });
  it("a signature over a different message is refused; malformed inputs are refused", async () => {
    const c = reg.createOwnerChallenge(PA, ownerA.address, SIWE, MANY);
    const sig = await ownerA.signMessage({ message: `${c.message} ` });
    expect(await code(reg.proveOwner(PA, c.nonce, sig, SIWE))).toBe("signature_mismatch");
    expect(await code(reg.proveOwner(PA, "nonce", sig, SIWE))).toBe("invalid_nonce");
    expect(await code(reg.proveOwner(PA, c.nonce, "0x1234", SIWE))).toBe("invalid_signature");
  });
  it("valid proof registers the Owner once; replaying the same signature -> challenge_used", async () => {
    const { c, sig } = await prove(PA, ownerA);
    const t = await reg.proveOwner(PA, c.nonce, sig, SIWE);
    expect(t.ownerAddress).toBe(ownerA.address);
    expect(await code(reg.proveOwner(PA, c.nonce, sig, SIWE))).toBe("challenge_used");
  });
  it("a tenant cannot switch to another Owner; one wallet cannot own two accounts", async () => {
    expect(() => reg.createOwnerChallenge(PA, ownerB.address, SIWE, MANY)).toThrow(
      /owner_already_set|already/,
    );
    const { c, sig } = await prove(PB, ownerA); // B tries to claim A's wallet
    expect(await code(reg.proveOwner(PB, c.nonce, sig, SIWE))).toBe("owner_in_use");
    const ok = await prove(PB, ownerB);
    expect((await reg.proveOwner(PB, ok.c.nonce, ok.sig, SIWE)).ownerAddress).toBe(ownerB.address);
  });
});

// ------------------------------------------------------------------------------ deployment verification
describe("M2 vault deployment verification (anvil 44005, production expectation)", () => {
  let anvil: Anvil;
  let pub: PublicClient;
  let goodTx: Hex;
  let byOtherTx: Hex;
  let foreignTokenTx: Hex;
  let transferTx: Hex;
  let anvil31337: Anvil;
  beforeAll(async () => {
    anvil = await startAnvil({ chainId: 44005 });
    anvil31337 = await startAnvil();
    const chain = chainFor({ chainId: 44005, name: "anvil-44005", rpcUrl: anvil.rpcUrl });
    pub = createPublicClient({ chain, transport: http(anvil.rpcUrl) }) as PublicClient;
    const test = createTestClient({ chain, mode: "anvil", transport: http(anvil.rpcUrl) });
    for (const o of [ownerA, ownerB]) await test.setBalance({ address: o.address, value: parseEther("10") });
    const pv = artifact("PolicyVault.sol", "PolicyVault");
    const { token, registry } = AEVUM_POLICY_VAULT_INPUTS;
    const send = async (from: Account, f: (w: ReturnType<typeof createWalletClient>) => Promise<Hex>) => {
      const w = createWalletClient({ account: from, chain, transport: http(anvil.rpcUrl) });
      const h = await f(w);
      await pub.waitForTransactionReceipt({ hash: h });
      return h;
    };
    goodTx = await send(ownerA, (w) =>
      w.deployContract({
        abi: pv.abi,
        bytecode: pv.bytecode,
        args: [token, registry],
        account: ownerA,
        chain,
      }),
    );
    byOtherTx = await send(ownerB, (w) =>
      w.deployContract({
        abi: pv.abi,
        bytecode: pv.bytecode,
        args: [token, registry],
        account: ownerB,
        chain,
      }),
    );
    const mockToken = await pub.waitForTransactionReceipt({
      hash: await send(ownerA, (w) => {
        const t = artifact("Tokens.sol", "MockUSD8");
        return w.deployContract({ abi: t.abi, bytecode: t.bytecode, account: ownerA, chain });
      }),
    });
    foreignTokenTx = await send(ownerA, (w) =>
      w.deployContract({
        abi: pv.abi,
        bytecode: pv.bytecode,
        args: [mockToken.contractAddress as Address, registry],
        account: ownerA,
        chain,
      }),
    );
    transferTx = await send(ownerA, (w) =>
      w.sendTransaction({ to: ownerB.address, value: 1n, account: ownerA, chain }),
    );
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
    await anvil31337?.stop();
  });
  const verify = (deployTx: string, owner: Address = ownerA.address, client: PublicClient = pub) =>
    verifyVaultDeployment(client, {
      chainId: 44005,
      owner,
      deployTx,
      expectationFor: tenantPolicyVaultExpectation,
      finality: TEST_FINALITY,
    });

  it("the Owner's own deployment of the committed build verifies (masked hash + immutables + owner())", async () => {
    const v = await verify(goodTx);
    expect(v.owner).toBe(ownerA.address);
    expect(v.deployBlock).toBeGreaterThan(0n);
  });
  it("deployed by another wallet -> deployer_not_owner", async () => {
    expect(await code(verify(byOtherTx))).toBe("deployer_not_owner");
  });
  it("foreign token -> vault_runtime_mismatch; a plain transfer -> not_a_contract_creation", async () => {
    expect(await code(verify(foreignTokenTx))).toBe("vault_runtime_mismatch");
    expect(await code(verify(transferTx))).toBe("not_a_contract_creation");
  });
  it("unknown tx, malformed hash, wrong chain", async () => {
    expect(await code(verify(`0x${"ab".repeat(32)}`))).toBe("deploy_tx_not_found");
    expect(await code(verify("0x1234"))).toBe("invalid_tx_hash");
    const other = createPublicClient({ transport: http(anvil31337.rpcUrl) }) as PublicClient;
    expect(await code(verify(goodTx, ownerA.address, other))).toBe("wrong_chain");
  });
  it("registry: only the proven Owner's verified deployment registers; one vault per tenant", async () => {
    const v = await verify(goodTx);
    expect(() => reg.registerVault(PB, v)).toThrow(/deployer_not_owner/);
    const rec = reg.registerVault(PA, v);
    expect(reg.registeredVault(rec.vaultAddress)?.ownerAddress).toBe(ownerA.address);
    expect(() => reg.registerVault(PA, v)).toThrow(/vault_already_registered/);
    expect(reg.vaultForPrincipal(PA).vaultAddress).toBe(rec.vaultAddress);
    expect(() => reg.vaultForPrincipal(PB)).toThrow(/vault_not_registered/);
  });
});

// ------------------------------------------------------------------------------ sessions (fixture chain)
describe("M2 Codex session registration (anvil 31337 fixture; fixture-token expectation injected)", () => {
  let anvil: Anvil;
  let fx: Fixture;
  let vaultB: Address;
  let sessionB: Account;
  let reg2: TenantRegistry;
  beforeAll(async () => {
    anvil = await startAnvil();
    fx = await deployFixture(anvil.rpcUrl);
    reg2 = new TenantRegistry(join(dir, "tenants2.sqlite"));
    // tenant B deploys its own vault against the fixture token/registry and creates a session for Codex
    const test = createTestClient({ mode: "anvil", transport: http(fx.rpcUrl) });
    await test.setBalance({ address: ownerB.address, value: parseEther("10") });
    const pv = artifact("PolicyVault.sol", "PolicyVault");
    const w = createWalletClient({ account: ownerB, transport: http(fx.rpcUrl) });
    const r = await fx.publicClient.waitForTransactionReceipt({
      hash: await w.deployContract({
        abi: pv.abi,
        bytecode: pv.bytecode,
        args: [fx.cfg.token, fx.cfg.registry],
        account: ownerB,
        chain: null,
      }),
    });
    vaultB = getAddress(r.contractAddress as Address);
    const fixtureExpectation: ExpectationFor = (t) =>
      policyVaultExpectation(
        {
          ...AEVUM_POLICY_VAULT_INPUTS,
          chainId: 31337,
          token: fx.cfg.token,
          registry: fx.cfg.registry,
          ...t,
        },
        // same committed build (runtime length + masked keccak); only token/registry/chain are the fixture's
        tenantPolicyVaultExpectation({ vault: t.vault, owner: t.owner }),
      );
    const v = await verifyVaultDeployment(fx.publicClient, {
      chainId: 31337,
      owner: ownerB.address,
      deployTx: r.transactionHash,
      expectationFor: fixtureExpectation,
      finality: TEST_FINALITY,
    });
    reg2.ensureTenant(PB);
    const c = reg2.createOwnerChallenge(PB, ownerB.address, { ...SIWE, chainId: 31337 }, MANY);
    await reg2.proveOwner(PB, c.nonce, await ownerB.signMessage({ message: c.message }), {
      ...SIWE,
      chainId: 31337,
    });
    reg2.registerVault(PB, v);
    sessionB = privateKeyToAccount(generatePrivateKey());
    const now = (await fx.publicClient.getBlock()).timestamp;
    await fx.write(ownerB, vaultB, policyVaultAbi as never, "createSession", [
      sessionB.address,
      10_000n,
      20_000n,
      now + 86400n,
      [fx.serviceId],
    ]);
  }, 120_000);
  afterAll(async () => {
    reg2?.close();
    await anvil?.stop();
  });

  it("session must exist on chain in the tenant's vault and allow the service", async () => {
    const s = await verifySessionOnChain(fx.publicClient, {
      vault: vaultB,
      session: sessionB.address,
      serviceId: fx.serviceId,
    });
    expect(s.sessionCap).toBe(20_000n);
    const stranger = privateKeyToAccount(generatePrivateKey()).address;
    expect(
      await code(
        verifySessionOnChain(fx.publicClient, { vault: vaultB, session: stranger, serviceId: fx.serviceId }),
      ),
    ).toBe("session_not_created");
    // a session of ANOTHER vault (the fixture's codex) is not a session of vault B
    expect(
      await code(
        verifySessionOnChain(fx.publicClient, {
          vault: vaultB,
          session: fx.accounts.codex.address,
          serviceId: fx.serviceId,
        }),
      ),
    ).toBe("session_not_created");
  });
  it("one active Codex session per vault; the Owner can never be a session; revoke frees the slot", () => {
    expect(() => reg2.registerSession(PB, ownerB.address)).toThrow(/session_is_owner/);
    const s = reg2.registerSession(PB, sessionB.address);
    expect(s.vaultAddress).toBe(vaultB);
    // T2: the partial unique index surfaces as a typed conflict (HTTP 409), not a raw SQLite error
    expect(() => reg2.registerSession(PB, privateKeyToAccount(generatePrivateKey()).address)).toThrow(
      expect.objectContaining({ name: "RegistryError", code: "active_session_exists" }),
    );
    expect(reg2.activeSessionOfVault(vaultB, sessionB.address)).toBeDefined();
    expect(reg2.activeSessionOfVault(fx.cfg.vault, sessionB.address)).toBeUndefined();
    reg2.revokeSession(PB, sessionB.address);
    expect(reg2.activeSessionOfVault(vaultB, sessionB.address)).toBeUndefined();
    expect(() => reg2.registerSession(PB, sessionB.address)).toThrow(/session_already_registered/);
  });
});
