import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AuditStore,
  assertPayTransaction,
  KeystoreError,
  keystoreSessionSigner,
  ProofMeterAgent,
  type SigningPolicy,
  SigningPolicyViolation,
} from "@proofmeter/mcp-server";
import { buildProviderApp } from "@proofmeter/provider-api";
import { DEMO_SERVICE_ID, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import {
  type Anvil,
  deployFixture,
  type Fixture,
  startAnvil,
  writeEphemeralKeystore,
} from "@proofmeter/testkit";
import type { FastifyInstance } from "fastify";
import {
  type Address,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  parseEther,
} from "viem";
import { toAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHILD_ENV_ALLOWLIST, childEnv } from "../scripts/child-env.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const VAULT: Address = "0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0";
const policy = (o: Partial<SigningPolicy> = {}): SigningPolicy => ({
  chainId: 31337,
  vault: VAULT,
  maxAmountRaw: 10_000n,
  maxFeeWei: 2n * 10n ** 15n,
  ...o,
});
const payData = (
  amount = 10_000n,
  att: typeof ZERO_ATTESTATION | Record<string, unknown> = ZERO_ATTESTATION,
  sig: Hex = "0x",
) =>
  encodeFunctionData({
    abi: policyVaultAbi,
    functionName: "pay",
    // biome-ignore lint/suspicious/noExplicitAny: test builds deliberately bad attestations
    args: [DEMO_SERVICE_ID, `0x${"11".repeat(32)}`, amount, 1, att as any, sig],
  });
const payTx = (o: Record<string, unknown> = {}) =>
  ({
    chainId: 31337,
    to: VAULT,
    data: payData(),
    gas: 250_000n,
    gasPrice: 1_000_000_000n,
    type: "legacy",
    ...o,
  }) as never;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "proofmeter-ks-"));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("signing policy: only tier-0 PolicyVault.pay", () => {
  it("accepts an exact pay transaction", () => {
    expect(() => assertPayTransaction(payTx(), policy())).not.toThrow();
  });
  it.each([
    ["wrong chain", { chainId: 1 }, "chain id"],
    ["missing chain id (no EIP-155)", { chainId: undefined }, "chain id"],
    ["other destination", { to: "0x0000000000000000000000000000000000000001" }, "PolicyVault"],
    ["native value", { value: 1n }, "native value"],
    [
      "other vault function",
      { data: encodeFunctionData({ abi: policyVaultAbi, functionName: "revokeSession", args: [VAULT] }) },
      "only PolicyVault.pay",
    ],
    [
      "token transfer",
      { data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [VAULT, 1n] }) },
      "only PolicyVault.pay",
    ],
    ["amount above signer ceiling", { data: payData(10_001n) }, "amount"],
    ["risk attestation (post-MVP)", { data: payData(10_000n, { ...ZERO_ATTESTATION, tier: 1 }) }, "tier-0"],
    ["attestation signature", { data: payData(10_000n, ZERO_ATTESTATION, "0x1234") }, "tier-0"],
    ["fee above limit", { gasPrice: 10n ** 13n }, "fee"],
    ["eip7702", { type: "eip7702", authorizationList: [] }, "type"],
  ])("refuses %s", (_n, o, msg) => {
    expect(() => assertPayTransaction(payTx(o), policy())).toThrow(SigningPolicyViolation);
    expect(() => assertPayTransaction(payTx(o), policy())).toThrow(msg);
  });
});

describe("authorizationList handling (EIP-7702)", () => {
  const AUTH = [{ address: VAULT, chainId: 31337, nonce: 0, r: "0x01", s: "0x01", yParity: 0 }];
  it("accepts a legacy pay with authorizationList undefined or []", () => {
    expect(() => assertPayTransaction(payTx({ authorizationList: undefined }), policy())).not.toThrow();
    expect(() => assertPayTransaction(payTx({ authorizationList: [] }), policy())).not.toThrow();
    expect(() => assertPayTransaction(payTx({ blobs: [], blobVersionedHashes: [] }), policy())).not.toThrow();
  });
  it("refuses a non-empty authorizationList even when the type says legacy", () => {
    expect(() => assertPayTransaction(payTx({ authorizationList: AUTH }), policy())).toThrow("type");
  });
  it("refuses type eip7702 with an empty or non-empty list", () => {
    expect(() => assertPayTransaction(payTx({ type: "eip7702", authorizationList: [] }), policy())).toThrow(
      "type",
    );
    expect(() => assertPayTransaction(payTx({ type: "eip7702", authorizationList: AUTH }), policy())).toThrow(
      "type",
    );
  });
});

describe("purchase child-process environment", () => {
  it("passes only allowlisted variables to the MCP child", () => {
    const env = childEnv({
      PATH: "/bin",
      HOME: "/home/x",
      PROOFMETER_SIGNER: "keystore",
      PROOFMETER_KEYSTORE_PASSWORD_FILE: "/secure/pw",
      AWS_SECRET_ACCESS_KEY: "canary-aws",
      GITHUB_TOKEN: "canary-gh",
      ALCHEMY_API_KEY: "canary-alchemy",
      ETH_PRIVATE_KEY: "canary-key",
      NODE_OPTIONS: "--require evil.js",
    });
    expect(Object.keys(env).every((k) => (CHILD_ENV_ALLOWLIST as readonly string[]).includes(k))).toBe(true);
    expect(JSON.stringify(env)).not.toContain("canary");
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env).toMatchObject({ PATH: "/bin", PROOFMETER_SIGNER: "keystore", PROOFMETER_RUNTIME: "claude" });
  });
});

describe("keystore loading", () => {
  it.each(["scrypt", "pbkdf2"] as const)("decrypts a %s keystore and exposes only the address", (kdf) => {
    const d = join(dir, kdf);
    mkdirSync(d);
    const ks = writeEphemeralKeystore(d, { kdf });
    const s = keystoreSessionSigner({
      ...ks,
      expectedAddress: ks.address,
      policy: policy(),
      forbiddenAddresses: [],
    });
    expect(s.kind).toBe("keystore");
    expect(s.address).toBe(ks.address);
    const pw = readFileSync(ks.passwordFile, "utf8").trim();
    const dump = JSON.stringify(s);
    expect(dump).not.toContain(pw);
    expect(Object.keys(s).sort()).toEqual(["account", "address", "assertChainAllowed", "kind"]);
    expect(Object.isFrozen(s)).toBe(true);
  });

  const fresh = (name: string) => {
    const d = join(dir, name);
    mkdirSync(d);
    return writeEphemeralKeystore(d);
  };

  it("wrong password: generic error that never echoes the password", () => {
    const ks = fresh("wrongpw");
    const real = readFileSync(ks.passwordFile, "utf8").trim();
    const bad = join(dir, "wrongpw", "bad.password");
    writeFileSync(bad, "not-the-password\n", { mode: 0o600 });
    let err: unknown;
    try {
      keystoreSessionSigner({
        ...ks,
        passwordFile: bad,
        expectedAddress: ks.address,
        policy: policy(),
        forbiddenAddresses: [],
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(KeystoreError);
    expect(String(err)).toContain("decryption failed");
    expect(String(err)).not.toContain("not-the-password");
    expect(String(err)).not.toContain(real);
  });

  it("refuses group/world-readable files, relative paths and files inside a forbidden directory", () => {
    const ks = fresh("perm");
    const base = { expectedAddress: ks.address, policy: policy(), forbiddenAddresses: [] };
    chmodSync(ks.passwordFile, 0o644);
    expect(() => keystoreSessionSigner({ ...ks, ...base })).toThrow("chmod 600");
    chmodSync(ks.passwordFile, 0o600);
    chmodSync(ks.keystorePath, 0o640);
    expect(() => keystoreSessionSigner({ ...ks, ...base })).toThrow("chmod 600");
    chmodSync(ks.keystorePath, 0o600);
    expect(() => keystoreSessionSigner({ ...ks, ...base, keystorePath: "rel/ks.json" })).toThrow("absolute");
    expect(() => keystoreSessionSigner({ ...ks, ...base, forbiddenDirs: [join(dir, "perm")] })).toThrow(
      "must not be inside",
    );
  });

  it("forbidden-directory containment follows symlinks (file, parent directory, forbidden dir itself)", () => {
    const ks = fresh("forbidden-real"); // keystore + password file really live here
    const forbidden = join(dir, "forbidden-real");
    const base = { expectedAddress: ks.address, policy: policy(), forbiddenAddresses: [] };
    const outside = join(dir, "outside");
    mkdirSync(outside);
    // 1. a symlinked file outside the forbidden dir pointing into it
    symlinkSync(ks.keystorePath, join(outside, "ks.json"));
    symlinkSync(ks.passwordFile, join(outside, "pw.txt"));
    expect(() =>
      keystoreSessionSigner({
        ...ks,
        ...base,
        keystorePath: join(outside, "ks.json"),
        forbiddenDirs: [forbidden],
      }),
    ).toThrow("must not be inside");
    expect(() =>
      keystoreSessionSigner({
        ...ks,
        ...base,
        passwordFile: join(outside, "pw.txt"),
        forbiddenDirs: [forbidden],
      }),
    ).toThrow("must not be inside");
    // 2. a symlinked parent directory pointing into the forbidden dir
    symlinkSync(forbidden, join(dir, "parent-link"));
    const viaParent = join(dir, "parent-link", ks.keystorePath.slice(forbidden.length + 1));
    expect(() =>
      keystoreSessionSigner({ ...ks, ...base, keystorePath: viaParent, forbiddenDirs: [forbidden] }),
    ).toThrow("must not be inside");
    // 3. the forbidden dir itself named through a symlink
    expect(() =>
      keystoreSessionSigner({ ...ks, ...base, forbiddenDirs: [join(dir, "parent-link")] }),
    ).toThrow("must not be inside");
    // legitimate: same files, through symlinks, with an unrelated forbidden dir
    const s = keystoreSessionSigner({
      ...ks,
      ...base,
      keystorePath: join(outside, "ks.json"),
      passwordFile: viaParent.replace(/[^/]+$/, ks.passwordFile.split("/").pop() as string),
      forbiddenDirs: [outside.replace(/outside$/, "unrelated")],
    });
    expect(s.address).toBe(ks.address);
  });

  it("refuses the Owner (forbidden address) and a key that is not the configured session address", () => {
    const ks = fresh("owner");
    expect(() =>
      keystoreSessionSigner({
        ...ks,
        expectedAddress: ks.address,
        policy: policy(),
        forbiddenAddresses: [ks.address],
      }),
    ).toThrow("forbidden address");
    expect(() =>
      keystoreSessionSigner({
        ...ks,
        expectedAddress: "0x0000000000000000000000000000000000000001",
        policy: policy(),
        forbiddenAddresses: [],
      }),
    ).toThrow("does not match");
  });

  it("refuses message, typed-data and off-policy transaction signing", async () => {
    const ks = fresh("sign");
    const s = keystoreSessionSigner({
      ...ks,
      expectedAddress: ks.address,
      policy: policy(),
      forbiddenAddresses: [],
    });
    const acct = s.account as import("viem").LocalAccount;
    await expect(acct.signMessage({ message: "hi" })).rejects.toThrow(SigningPolicyViolation);
    await expect(
      acct.signTypedData({ types: {}, primaryType: "EIP712Domain", domain: {}, message: {} } as never),
    ).rejects.toThrow(SigningPolicyViolation);
    await expect(acct.signTransaction(payTx({ value: 1n }))).rejects.toThrow("native value");
    await expect(acct.signTransaction(payTx())).resolves.toMatch(/^0x/);
  });

  it("Aevum (44005) stays disabled unless live signing is explicitly enabled for 44005", async () => {
    const ks = fresh("aevum");
    const off = keystoreSessionSigner({
      ...ks,
      expectedAddress: ks.address,
      policy: policy({ chainId: 44005 }),
      forbiddenAddresses: [],
    });
    expect(() => off.assertChainAllowed(44005)).toThrow("not enabled");
    await expect(
      (off.account as import("viem").LocalAccount).signTransaction(payTx({ chainId: 44005 })),
    ).rejects.toThrow("not enabled");
    const on = keystoreSessionSigner({
      ...ks,
      expectedAddress: ks.address,
      policy: policy({ chainId: 44005, liveSigningEnabledFor: 44005 }),
      forbiddenAddresses: [],
    });
    expect(() => on.assertChainAllowed(44005)).not.toThrow();
    expect(() => on.assertChainAllowed(31337)).toThrow("only signs on chain 44005");
  });
});

describe("keystore signer end to end on anvil", () => {
  let anvil: Anvil;
  let fx: Fixture;
  let provider: FastifyInstance;
  let providerUrl: string;
  let ks: ReturnType<typeof writeEphemeralKeystore>;

  beforeAll(async () => {
    const d = join(dir, "e2e");
    mkdirSync(d);
    ks = writeEphemeralKeystore(d);
    anvil = await startAnvil();
    const codexStub = "0x00000000000000000000000000000000000c0dE5" as Address;
    fx = await deployFixture(anvil.rpcUrl, { sessionAddresses: { claude: ks.address, codex: codexStub } });
    await createTestClient({ chain: foundry, mode: "anvil", transport: http(anvil.rpcUrl) }).setBalance({
      address: ks.address,
      value: parseEther("1"),
    });
    provider = buildProviderApp({
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      serviceId: fx.serviceId,
      dbPath: join(d, "provider.sqlite"),
    });
    await provider.listen({ port: 0, host: "127.0.0.1" });
    providerUrl = `http://127.0.0.1:${(provider.server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    await provider?.close();
    await anvil?.stop();
  });

  it("MCP agent pays through HTTP 402 with the keystore signer; the receipt verifies", async () => {
    const signer = keystoreSessionSigner({
      ...ks,
      expectedAddress: ks.address,
      policy: { chainId: 31337, vault: fx.cfg.vault, maxAmountRaw: 10_000n, maxFeeWei: 2n * 10n ** 15n },
      forbiddenAddresses: [fx.accounts.owner.address],
    });
    const agent = new ProofMeterAgent({
      capability: "owner_live",
      cfg: fx.cfg,
      publicClient: fx.publicClient,
      signer,
      runtime: "claude",
      providerUrl,
      audits: new AuditStore(join(dir, "e2e", "mcp.sqlite")),
    });
    const r = await agent.payAndCall("/v1/market-data/ETH");
    expect(r.agentVerification.status).toBe("verified");
    expect(r.audit.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.stringify(r)).not.toContain(readFileSync(ks.passwordFile, "utf8").trim());
  });

  const MCP_DIST = resolve(HERE, "../../../packages/mcp-server/dist/main.js");
  it.skipIf(!existsSync(MCP_DIST))(
    "real MCP stdio server + keystore signer: scripts/claude-purchase.ts pays and writes evidence",
    async () => {
      const d = join(dir, "e2e");
      const net = join(d, "network.json");
      writeFileSync(net, JSON.stringify({ ...fx.cfg, deploymentBlock: fx.cfg.deploymentBlock.toString() }));
      const evidenceDir = join(d, "evidence");
      const run = (extra: string[]) =>
        promisify(execFile)(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", "scripts/claude-purchase.ts", ...extra],
          {
            cwd: resolve(HERE, ".."),
            env: {
              PATH: process.env.PATH ?? "",
              HOME: d,
              PROOFMETER_NETWORK_JSON: net,
              PROOFMETER_PROVIDER_URL: providerUrl,
              PROOFMETER_SESSION_ADDRESS: ks.address,
              PROOFMETER_SIGNER: "keystore",
              PROOFMETER_KEYSTORE_PATH: ks.keystorePath,
              PROOFMETER_KEYSTORE_PASSWORD_FILE: ks.passwordFile,
              PROOFMETER_EVIDENCE_DIR: evidenceDir,
              PROOFMETER_SESSION_REGISTRY_DIR: join(d, "sessions"),
              MCP_DB: join(d, "mcp-stdio.sqlite"),
              OPS_DB: join(d, "ops-stdio.sqlite"),
            },
          },
        );
      // the fixture session is generation 1
      const { stdout } = await run(["--expect-generation", "1"]);
      const ev = JSON.parse(stdout);
      expect(ev.agentVerification.status).toBe("verified");
      expect(ev.independentCheck.verdict).toBe("pass");
      expect(ev.independentCheck.assertions.map((x: { id: string }) => x.id)).toEqual([
        "receipt_status_success",
        "tx_to_policy_vault",
        "single_vault_receipt_event",
        "event_emitter_policy_vault",
        "session",
        "request_id",
        "service_id",
        "amount_raw",
        "session_generation",
      ]);
      expect(ev.independentCheck.assertions.every((x: { ok: boolean }) => x.ok)).toBe(true);

      // a wrong expectation must fail the purchase (non-zero exit), naming the failed assertion
      const bad = await run(["--expect-generation", "2"]).catch((e) => e);
      expect(bad.code).not.toBe(0);
      expect(String(bad.stderr)).toContain("independent receipt check FAILED: session_generation");
      expect((ev.resource as { symbol: string }).symbol).toBe("ETH");
      expect(stdout).not.toContain(readFileSync(ks.passwordFile, "utf8").trim());
    },
    60_000,
  );

  it("regression: the exact transaction viem passes to signTransaction for a legacy pay is accepted", async () => {
    let captured: Record<string, unknown> | undefined;
    const probe = toAccount({
      address: ks.address,
      signMessage: async () => "0x",
      signTypedData: async () => "0x",
      async signTransaction(tx) {
        captured = tx as Record<string, unknown>;
        throw new Error("probe: not sending");
      },
    });
    const w = createWalletClient({ account: probe, chain: foundry, transport: http(anvil.rpcUrl) });
    await expect(
      w.writeContract({
        address: fx.cfg.vault,
        abi: policyVaultAbi,
        functionName: "pay",
        args: [fx.serviceId, `0x${"22".repeat(32)}`, 10_000n, 1, ZERO_ATTESTATION, "0x"],
        gas: 300_000n,
        type: "legacy",
      }),
    ).rejects.toThrow();
    expect(captured).toBeDefined();
    expect(captured?.type).toBe("legacy");
    expect("authorizationList" in (captured ?? {})).toBe(true); // the key viem actually sets
    const pol = { chainId: 31337, vault: fx.cfg.vault, maxAmountRaw: 10_000n, maxFeeWei: 2n * 10n ** 15n };
    expect(() => assertPayTransaction(captured as never, pol)).not.toThrow();
    expect(() =>
      assertPayTransaction(
        { ...(captured as object), authorizationList: [{ address: fx.cfg.vault }] } as never,
        pol,
      ),
    ).toThrow("type");
  });

  it("the same signer cannot be used to move tokens or call other contracts (nothing is broadcast)", async () => {
    const signer = keystoreSessionSigner({
      ...ks,
      expectedAddress: ks.address,
      policy: { chainId: 31337, vault: fx.cfg.vault, maxAmountRaw: 10_000n, maxFeeWei: 2n * 10n ** 15n },
      forbiddenAddresses: [],
    });
    const w = createWalletClient({ account: signer.account, chain: foundry, transport: http(anvil.rpcUrl) });
    const nonce = await fx.publicClient.getTransactionCount({ address: ks.address });
    await expect(w.sendTransaction({ to: fx.accounts.stranger.address, value: 1n })).rejects.toThrow();
    await expect(
      w.writeContract({
        address: fx.cfg.token,
        abi: erc20Abi,
        functionName: "approve",
        args: [ks.address, 1n],
      }),
    ).rejects.toThrow();
    await expect(
      w.writeContract({
        address: fx.cfg.vault,
        abi: policyVaultAbi,
        functionName: "revokeSession",
        args: [ks.address],
      }),
    ).rejects.toThrow();
    expect(await fx.publicClient.getTransactionCount({ address: ks.address })).toBe(nonce);
  });
});
