/**
 * Security closure, cross-package checks:
 *  D2  the Dashboard's pinned vault identity equals the H2 constants (no drift), and its wallet-RPC vault
 *      check agrees with H2 on real deployed runtime code (local Anvil with chain id 44005).
 *  F1  the hosted services refuse over-permissive database files and create new ones 0640.
 *  T5  the Provider's registry reader does not treat a suspended vault (or its sessions) as registered.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  AEVUM_POLICY_VAULT_INPUTS,
  POLICY_VAULT_IMMUTABLE_RANGES,
  tenantPolicyVaultExpectation,
  verifyRuntimeCode,
} from "@proofmeter/mcp-server";
import {
  REGISTRY_BUSY_TIMEOUT_MS,
  RegistryUnavailableError,
  tenantRegistryReader,
} from "@proofmeter/provider-api";
import { AEVUM_TESTNET, policyVaultAbi } from "@proofmeter/shared";
import {
  POLICY_VAULT_CREATION_CODE,
  POLICY_VAULT_CREATION_CODE_SHA256,
  TenantRegistry,
} from "@proofmeter/tenant";
import { type Anvil, startAnvil } from "@proofmeter/testkit";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeDeployData,
  getAddress,
  type Hex,
  http,
  type PublicClient,
  parseEther,
  toFunctionSelector,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertPinnedVault,
  checkPinnedRuntime,
  PINNED_IMMUTABLE_RANGES,
  PINNED_VAULT,
  pinnedImmutableValues,
  sha256Hex,
} from "../../../apps/dashboard/src/tenant/pinned.js";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pm-closure-int-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// ------------------------------------------------------------------------------------------------- D2
describe("D2 pinned Dashboard identity equals H2 (drift guard)", () => {
  it("chain, token, registry, EIP-712 domain, build and immutable layout", async () => {
    expect(PINNED_VAULT.chainId).toBe(AEVUM_POLICY_VAULT_INPUTS.chainId);
    expect(PINNED_VAULT.token).toBe(AEVUM_POLICY_VAULT_INPUTS.token);
    expect(PINNED_VAULT.registry).toBe(AEVUM_POLICY_VAULT_INPUTS.registry);
    expect(PINNED_VAULT.token).toBe(AEVUM_TESTNET.token);
    expect(PINNED_VAULT.registry).toBe(AEVUM_TESTNET.registry);
    expect(PINNED_VAULT.eip712Name).toBe(AEVUM_POLICY_VAULT_INPUTS.eip712Name);
    expect(PINNED_VAULT.eip712Version).toBe(AEVUM_POLICY_VAULT_INPUTS.eip712Version);
    const build = tenantPolicyVaultExpectation({
      vault: "0x1234567890123456789012345678901234567890",
      owner: AEVUM_POLICY_VAULT_INPUTS.owner,
    });
    expect(PINNED_VAULT.runtimeLength).toBe(build.runtimeLength);
    expect(PINNED_VAULT.maskedRuntimeKeccak).toBe(build.maskedRuntimeKeccak);
    expect(PINNED_IMMUTABLE_RANGES).toEqual(POLICY_VAULT_IMMUTABLE_RANGES);
    expect(PINNED_VAULT.creationCodeSha256).toBe(POLICY_VAULT_CREATION_CODE_SHA256);
    expect(await sha256Hex(POLICY_VAULT_CREATION_CODE as Hex)).toBe(POLICY_VAULT_CREATION_CODE_SHA256);
  });
  it("immutable values equal H2's for a tenant vault", () => {
    const vault = "0x1234567890123456789012345678901234567890" as Address;
    const owner = AEVUM_POLICY_VAULT_INPUTS.owner;
    const h2 = tenantPolicyVaultExpectation({ vault, owner });
    const mine = pinnedImmutableValues(vault, owner);
    for (const i of h2.immutables) expect(mine[i.name], i.name).toBe(i.value);
  });
});

describe("D2 wallet-RPC vault check on real runtime code (anvil, chain 44005)", () => {
  let anvil: Anvil;
  let pub: PublicClient;
  const owner = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  let good: Address;
  let foreignToken: Address;
  let byOther: Address;
  const eth = () => ({ request: (a: { method: string; params?: unknown[] }) => pub.request(a as never) });

  beforeAll(async () => {
    anvil = await startAnvil({ chainId: 44005 });
    pub = createPublicClient({ transport: http(anvil.rpcUrl) }) as PublicClient;
    const t = createTestClient({ mode: "anvil", transport: http(anvil.rpcUrl) });
    for (const a of [owner, other]) await t.setBalance({ address: a.address, value: parseEther("10") });
    const deploy = async (acct: typeof owner, token: Address) => {
      const w = createWalletClient({ account: acct, transport: http(anvil.rpcUrl) });
      const hash = await w.sendTransaction({
        data: encodeDeployData({
          abi: policyVaultAbi,
          bytecode: POLICY_VAULT_CREATION_CODE as Hex,
          args: [token, PINNED_VAULT.registry],
        }),
        chain: null,
        account: acct,
      });
      return getAddress((await pub.waitForTransactionReceipt({ hash })).contractAddress as Address);
    };
    good = await deploy(owner, PINNED_VAULT.token);
    foreignToken = await deploy(owner, "0x9999999999999999999999999999999999999999");
    byOther = await deploy(other, PINNED_VAULT.token);
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  it("the Owner's own pinned-build vault passes, exactly where H2 passes", async () => {
    const code = await pub.getCode({ address: good });
    expect(checkPinnedRuntime(code, good, owner.address)).toBeUndefined();
    expect(
      verifyRuntimeCode(code, tenantPolicyVaultExpectation({ vault: good, owner: owner.address })),
    ).toBeUndefined();
    await expect(assertPinnedVault(eth(), good, owner.address)).resolves.toBeUndefined();
  });
  it("a vault with another token, another owner, or a different address is refused (H2 refuses too)", async () => {
    for (const [vault, who] of [
      [foreignToken, owner.address],
      [byOther, owner.address],
      [good, other.address],
    ] as const) {
      const code = await pub.getCode({ address: vault });
      expect(checkPinnedRuntime(code, vault, who)).toBeDefined();
      expect(verifyRuntimeCode(code, tenantPolicyVaultExpectation({ vault, owner: who }))).toBeDefined();
      await expect(assertPinnedVault(eth(), vault, who)).rejects.toThrow(/Nothing was sent/);
    }
    // the same code read for another address: cachedThis/domain separator differ
    const code = await pub.getCode({ address: good });
    expect(checkPinnedRuntime(code, byOther, owner.address)).toMatch(/EIP712|cachedThis|not the expected/);
  });
  it("pinned runtime but owner()/token()/registry() answering otherwise is refused (defense in depth)", async () => {
    for (const name of ["owner", "token", "registry"]) {
      const selector = toFunctionSelector(`${name}()`);
      // forge exactly the call to `name()` (matched by selector: the three reads run concurrently)
      const forged = {
        request: async (a: { method: string; params?: unknown[] }) => {
          const data = (a.params?.[0] as { data?: string; input?: string } | undefined) ?? {};
          const input = (data.data ?? data.input ?? "").toLowerCase();
          if (a.method === "eth_call" && input.startsWith(selector))
            return `0x${"00".repeat(12)}${"99".repeat(20)}`;
          return pub.request(a as never);
        },
      };
      await expect(assertPinnedVault(forged, good, owner.address), name).rejects.toThrow(
        new RegExp(`${name}\\(\\)`),
      );
    }
  });
  it("an EOA (no code) is refused", async () => {
    await expect(assertPinnedVault(eth(), owner.address, owner.address)).rejects.toThrow(/no contract code/);
  });
});

// ------------------------------------------------------------------------------------------------- F1
async function run(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number | "listening"; out: string }> {
  const child: ChildProcess = spawn(process.execPath, [script], {
    env: { PATH: process.env.PATH ?? "", PORT: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout?.on("data", (d) => {
    out += String(d);
  });
  child.stderr?.on("data", (d) => {
    out += String(d);
  });
  const exited = new Promise<number>((r) => child.once("exit", (c) => r(c ?? -1)));
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      const c = await Promise.race([
        exited,
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 150)),
      ]);
      if (typeof c === "number") return { code: c, out };
      if (/listening at http/.test(out)) return { code: "listening", out };
    }
    throw new Error(`neither exited nor listened: ${out}`);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  }
}

describe("F1 hosted services and database permissions (spawned)", () => {
  const SERVER = join(ROOT, "packages/provider-api/dist/server.js");
  const TENANT = join(ROOT, "packages/tenant/dist/main.js");
  const network = () => {
    const p = join(dir, "network.json");
    writeFileSync(
      p,
      JSON.stringify({
        name: "local",
        chainId: 31337,
        rpcUrl: "http://127.0.0.1:9",
        token: "0x3333333333333333333333333333333333333333",
        tokenDecimals: 6,
        vault: "0x4444444444444444444444444444444444444444",
        registry: "0x5555555555555555555555555555555555555555",
        deploymentBlock: "0",
      }),
    );
    return p;
  };
  const providerEnv = (d: string) => ({
    PROOFMETER_PROVIDER_MODE: "single-vault",
    PROOFMETER_NETWORK_JSON: network(),
    PROVIDER_DB: join(d, "provider.sqlite"),
    OPS_DB: join(d, "ops.sqlite"),
    DISAGREEMENT_DB: join(d, "ledger.sqlite"),
  });

  it("the Provider creates its databases 0640 under umask 027", async () => {
    const d = mkdtempSync(join(dir, "p-"));
    const r = await run(SERVER, providerEnv(d));
    expect(r.code, r.out).toBe("listening");
    for (const f of ["provider.sqlite", "ops.sqlite", "ledger.sqlite"])
      expect(statSync(join(d, f)).mode & 0o777, f).toBe(0o640);
  });

  it("the Provider refuses an existing world-readable database or journal, and leaves its mode alone", async () => {
    for (const f of ["provider.sqlite", "ops.sqlite-journal", "ledger.sqlite"]) {
      const d = mkdtempSync(join(dir, "p-"));
      writeFileSync(join(d, f), "");
      chmodSync(join(d, f), 0o644);
      const r = await run(SERVER, providerEnv(d));
      expect(r.code, f).not.toBe("listening");
      expect(r.out).toMatch(/has mode 644/);
      expect(statSync(join(d, f)).mode & 0o777).toBe(0o644);
    }
  });

  it("the Provider refuses a group-writable tenant registry in multi-tenant mode", async () => {
    const d = mkdtempSync(join(dir, "p-"));
    const reg = join(d, "tenants.sqlite");
    new TenantRegistry(reg).close();
    chmodSync(reg, 0o660);
    const r = await run(SERVER, {
      ...providerEnv(d),
      PROOFMETER_PROVIDER_MODE: "multi-tenant",
      PROOFMETER_TENANT_REGISTRY_DB: reg,
    });
    expect(r.code).not.toBe("listening");
    expect(r.out).toMatch(/has mode 660/);
  });

  it("the tenant service refuses an existing world-readable registry", async () => {
    const d = mkdtempSync(join(dir, "t-"));
    writeFileSync(join(d, "tenants.sqlite"), "");
    chmodSync(join(d, "tenants.sqlite"), 0o644);
    const r = await run(TENANT, {
      TENANT_DATA_DIR: d,
      PROOFMETER_RPC_URL: "http://127.0.0.1:9",
      AUTH0_ISSUER: "https://tenant.auth0.test/",
      AUTH0_AUDIENCE: "https://api.proofmeter.test",
      SIWE_DOMAIN: "proofmeter.test",
      SIWE_URI: "https://proofmeter.test",
    });
    expect(r.code).not.toBe("listening");
    expect(r.out).toMatch(/tenants\.sqlite has mode 644/);
  });
});

// ------------------------------------------------------------------------------------------------- T5
describe("T5 Provider registry reader excludes suspended vaults", () => {
  it("a suspended vault and its session are not registered; restored when cleared", async () => {
    const p = join(dir, "reader.sqlite");
    const reg = new TenantRegistry(p);
    const o = privateKeyToAccount(generatePrivateKey());
    const SIWE = { domain: "proofmeter.test", uri: "https://proofmeter.test", chainId: 44005 };
    const P = "https://tenant.auth0.test/|auth0|r";
    reg.ensureTenant(P);
    const c = reg.createOwnerChallenge(P, o.address, SIWE);
    await reg.proveOwner(P, c.nonce, await o.signMessage({ message: c.message }), SIWE);
    const vault = getAddress(`0x${"ab".repeat(20)}`);
    const session = getAddress(`0x${"cd".repeat(20)}`);
    reg.registerVault(P, {
      vaultAddress: vault,
      deployTx: `0x${"01".repeat(32)}`,
      deployBlock: 1n,
      deployBlockHash: `0x${"02".repeat(32)}`,
      owner: o.address,
    });
    reg.registerSession(P, session);
    const reader = tenantRegistryReader(p);
    expect(reader.isRegisteredVault(vault)).toBe(true);
    expect(reader.isActiveSession(vault, session)).toBe(true);
    reg.suspendVault(vault, "deploy_tx_missing");
    expect(reader.isRegisteredVault(vault)).toBe(false);
    expect(reader.isActiveSession(vault, session)).toBe(false);
    reg.clearSuspension(vault);
    expect(reader.isRegisteredVault(vault)).toBe(true);
    // unknown is a decision (false); a locked or missing registry is "unavailable", never false
    expect(reader.isRegisteredVault(getAddress(`0x${"ef".repeat(20)}`))).toBe(false);
    const lock = new DatabaseSync(p);
    lock.exec("BEGIN EXCLUSIVE");
    const t0 = Date.now();
    expect(() => reader.isActiveSession(vault, session)).toThrow(RegistryUnavailableError);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(REGISTRY_BUSY_TIMEOUT_MS - 100); // busy_timeout waited
    lock.exec("ROLLBACK");
    lock.close();
    expect(reader.isActiveSession(vault, session)).toBe(true);
    reg.close();
    expect(() => tenantRegistryReader(join(dir, "absent.sqlite")).isRegisteredVault(vault)).toThrow(
      RegistryUnavailableError,
    );
  }, 20_000);
});
