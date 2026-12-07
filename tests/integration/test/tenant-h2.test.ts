/**
 * M1 — dynamic, tenant-verified H2 vault identity. Local Anvil with chain id 44005 only (no Aevum RPC).
 * Each tenant deploys the committed PolicyVault build from their own Owner wallet with the REAL Aevum
 * tUSD8 and ServiceRegistry addresses as constructor arguments, exactly as a reviewer does on Aevum.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AEVUM_POLICY_VAULT_INPUTS,
  type BoundaryRpc,
  createLiveSigningBoundary,
  hostedSessionSigner,
  keystoreSessionSigner,
  type RuntimeExpectation,
  SigningBoundaryRefusal,
  type SigningPolicy,
  SigningPolicyViolation,
  tenantPolicyVaultExpectation,
  verifyRuntimeCode,
} from "@proofmeter/mcp-server";
import { chainFor, DEMO_SERVICE_ID, policyVaultAbi, ZERO_ATTESTATION } from "@proofmeter/shared";
import { type Anvil, artifact, startAnvil, writeEphemeralKeystore } from "@proofmeter/testkit";
import {
  type Account,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  hexToBytes,
  http,
  type LocalAccount,
  parseEther,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const committed = JSON.parse(readFileSync(resolve(ROOT, "deployments/aevum-testnet.runtime.json"), "utf8"));

let anvil: Anvil;
let dir: string;
let rpcUrl: string;
const ownerA: Account = privateKeyToAccount(generatePrivateKey());
const ownerB: Account = privateKeyToAccount(generatePrivateKey());
let vaultA: Address;
let vaultB: Address;
let vaultForeignToken: Address;
let vaultForeignRegistry: Address;
let ksA: ReturnType<typeof writeEphemeralKeystore>;
let ksB: ReturnType<typeof writeEphemeralKeystore>;

const payData = () =>
  encodeFunctionData({
    abi: policyVaultAbi,
    functionName: "pay",
    args: [DEMO_SERVICE_ID, `0x${"33".repeat(32)}`, 10_000n, 1, ZERO_ATTESTATION, "0x"],
  });
const tx = (to: Address) =>
  ({
    chainId: 44005,
    to,
    data: payData(),
    gas: 250_000n,
    gasPrice: 1_000_000_000n,
    nonce: 0,
    type: "legacy",
  }) as never;
const policy = (vault: Address): SigningPolicy => ({
  chainId: 44005,
  vault,
  maxAmountRaw: 10_000n,
  maxFeeWei: 2n * 10n ** 15n,
  liveSigningEnabledFor: 44005,
});
const rpc = (): BoundaryRpc => {
  const c = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) });
  return { request: (a) => c.request(a as never) };
};
const boundary = (expectation: RuntimeExpectation, signer: Address) =>
  createLiveSigningBoundary({ rpc: rpc(), expectedSigner: signer, expectation, timeoutMs: 2000 });
const signer = (ks: typeof ksA, expectation: RuntimeExpectation, vault: Address, forbidden: Address[] = []) =>
  keystoreSessionSigner({
    ...ks,
    expectedAddress: ks.address,
    policy: policy(vault),
    forbiddenAddresses: forbidden,
    liveBoundary: boundary(expectation, ks.address),
  });
const acct = (s: ReturnType<typeof signer>) => s.account as LocalAccount;
async function refusal(p: Promise<unknown> | (() => unknown)): Promise<SigningBoundaryRefusal> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    expect(e).toBeInstanceOf(SigningBoundaryRefusal);
    return e as SigningBoundaryRefusal;
  }
  throw new Error("expected a SigningBoundaryRefusal");
}
const code = async (a: Address) =>
  (await createPublicClient({ transport: http(rpcUrl) }).getCode({ address: a })) as Hex;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pm-tenant-h2-"));
  ksA = writeEphemeralKeystore(mkdtempSync(join(dir, "a-")));
  ksB = writeEphemeralKeystore(mkdtempSync(join(dir, "b-")));
  anvil = await startAnvil({ chainId: 44005 });
  rpcUrl = anvil.rpcUrl;
  const chain = chainFor({ chainId: 44005, name: "anvil-44005", rpcUrl });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  const test = createTestClient({ chain, mode: "anvil", transport: http(rpcUrl) });
  for (const o of [ownerA, ownerB]) await test.setBalance({ address: o.address, value: parseEther("10") });
  const deploy = async (from: Account, a: ReturnType<typeof artifact>, args: unknown[] = []) => {
    const w = createWalletClient({ account: from, chain, transport: http(rpcUrl) });
    const r = await pub.waitForTransactionReceipt({
      hash: await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args }),
    });
    if (!r.contractAddress || r.status !== "success") throw new Error("deploy failed");
    return r.contractAddress;
  };
  const pv = artifact("PolicyVault.sol", "PolicyVault");
  const { token, registry } = AEVUM_POLICY_VAULT_INPUTS;
  // reviewer deployments: committed build + real Aevum tUSD8 and ServiceRegistry addresses
  vaultA = await deploy(ownerA, pv, [token, registry]);
  vaultB = await deploy(ownerB, pv, [token, registry]);
  // adversarial deployments by A: same build, foreign token or foreign registry
  const mockToken = await deploy(ownerA, artifact("Tokens.sol", "MockUSD8"));
  const mockRegistry = await deploy(ownerA, artifact("ServiceRegistry.sol", "ServiceRegistry"));
  vaultForeignToken = await deploy(ownerA, pv, [mockToken, registry]);
  vaultForeignRegistry = await deploy(ownerA, pv, [token, mockRegistry]);
}, 120_000);

afterAll(async () => {
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("M1 dry run: a reviewer's own vault matches the committed build exactly", () => {
  it("masked runtime hash, length and every immutable match tenantPolicyVaultExpectation({vault, owner})", async () => {
    for (const [vault, owner] of [
      [vaultA, ownerA.address],
      [vaultB, ownerB.address],
    ] as const) {
      const e = tenantPolicyVaultExpectation({ vault, owner });
      expect(e.runtimeLength).toBe(committed.runtimeLength);
      expect(e.maskedRuntimeKeccak).toBe(committed.maskedRuntimeKeccak);
      expect(e.chainId).toBe(44005);
      expect(verifyRuntimeCode(await code(vault), e)).toBeUndefined();
    }
  });

  it("only vault and owner vary; chain, token, registry, EIP-712 and build are fixed", () => {
    const a = tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address });
    const b = tenantPolicyVaultExpectation({ vault: vaultB, owner: ownerB.address });
    const val = (e: RuntimeExpectation, n: string) => e.immutables.find((i) => i.name === n)?.value;
    for (const n of [
      "PolicyVault.token",
      "PolicyVault.registry",
      "EIP712._cachedChainId",
      "EIP712._hashedName",
    ])
      expect(val(a, n)).toBe(val(b, n));
    for (const n of ["PolicyVault.owner", "EIP712._cachedThis", "EIP712._cachedDomainSeparator"])
      expect(val(a, n)).not.toBe(val(b, n));
    expect(Object.isFrozen(a)).toBe(true);
  });

  it("rejects malformed tenant identities", () => {
    expect(() => tenantPolicyVaultExpectation({ vault: "0x12" as Address, owner: ownerA.address })).toThrow();
    expect(() =>
      tenantPolicyVaultExpectation({
        vault: "0x0000000000000000000000000000000000000000",
        owner: ownerA.address,
      }),
    ).toThrow(/non-zero/);
    expect(() => tenantPolicyVaultExpectation({ vault: vaultA, owner: vaultA })).toThrow(/differ/);
  });
});

describe("M1 tenant signing passes for the tenant's own vault", () => {
  it("tenant A's session signs a tier-0 pay to vault A after fresh eth_chainId + eth_getCode", async () => {
    const s = signer(ksA, tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address }), vaultA, [
      ownerA.address,
    ]);
    await expect(acct(s).signTransaction(tx(vaultA))).resolves.toMatch(/^0x/);
  });
  it("tenant B's session signs for vault B", async () => {
    const s = signer(ksB, tenantPolicyVaultExpectation({ vault: vaultB, owner: ownerB.address }), vaultB);
    await expect(acct(s).signTransaction(tx(vaultB))).resolves.toMatch(/^0x/);
  });
});

describe("M1 negative: H2 refuses every identity mismatch before signing", () => {
  it("foreign Owner: vault A presented with Owner B -> immutable_mismatch (PolicyVault.owner)", async () => {
    const s = signer(ksA, tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerB.address }), vaultA);
    const r = await refusal(acct(s).signTransaction(tx(vaultA)));
    expect(r.code).toBe("immutable_mismatch");
    expect(r.detail).toMatch(/PolicyVault\.owner/);
  });
  it("foreign token: same build deployed with another token -> immutable_mismatch (PolicyVault.token)", async () => {
    const s = signer(
      ksA,
      tenantPolicyVaultExpectation({ vault: vaultForeignToken, owner: ownerA.address }),
      vaultForeignToken,
    );
    const r = await refusal(acct(s).signTransaction(tx(vaultForeignToken)));
    expect(r.code).toBe("immutable_mismatch");
    expect(r.detail).toMatch(/PolicyVault\.token/);
  });
  it("foreign registry: same build deployed with another ServiceRegistry -> immutable_mismatch (registry)", async () => {
    const s = signer(
      ksA,
      tenantPolicyVaultExpectation({ vault: vaultForeignRegistry, owner: ownerA.address }),
      vaultForeignRegistry,
    );
    const r = await refusal(acct(s).signTransaction(tx(vaultForeignRegistry)));
    expect(r.code).toBe("immutable_mismatch");
    expect(r.detail).toMatch(/PolicyVault\.registry/);
  });
  it("wrong runtime bytecode: one flipped opcode byte at the tenant's vault -> code_mismatch", async () => {
    const test = createTestClient({ mode: "anvil", transport: http(rpcUrl) });
    const original = await code(vaultA);
    const b = hexToBytes(original);
    b[100] = (b[100] as number) ^ 0xff;
    await test.setCode({ address: vaultA, bytecode: toHex(b) });
    try {
      const s = signer(ksA, tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address }), vaultA);
      expect((await refusal(acct(s).signTransaction(tx(vaultA)))).code).toBe("code_mismatch");
    } finally {
      await test.setCode({ address: vaultA, bytecode: original });
    }
  });
  it("other tenant's / unregistered vault: A's signer refuses vault B at load and as a destination", async () => {
    const eA = tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address });
    expect((await refusal(() => signer(ksA, eA, vaultB))).code).toBe("vault_not_pinned");
    // layer 1 (signer policy) refuses first; layer 2 (H2 boundary) refuses independently
    const s = signer(ksA, eA, vaultA);
    await expect(acct(s).signTransaction(tx(vaultB))).rejects.toThrow(SigningPolicyViolation);
    await expect(acct(s).signTransaction(tx(vaultB))).rejects.toThrow(
      /destination must be the configured PolicyVault/,
    );
    expect((await refusal(boundary(eA, ksA.address).check(tx(vaultB), ksA.address))).code).toBe(
      "vault_not_pinned",
    );
  });
  it("wrong transaction destination: an arbitrary contract address -> vault_not_pinned", async () => {
    const eA = tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address });
    const other = "0x00000000000000000000000000000000DeaDBeef" as Address;
    const s = signer(ksA, eA, vaultA);
    await expect(acct(s).signTransaction(tx(other))).rejects.toThrow(
      /destination must be the configured PolicyVault/,
    );
    expect((await refusal(boundary(eA, ksA.address).check(tx(other), ksA.address))).code).toBe(
      "vault_not_pinned",
    );
  });
  it("wrong session signer: B's keystore bound to A's session address -> signer_mismatch", async () => {
    const eA = tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address });
    const b = createLiveSigningBoundary({
      rpc: rpc(),
      expectedSigner: ksA.address,
      expectation: eA,
      timeoutMs: 2000,
    });
    expect((await refusal(b.check(tx(vaultA), ksB.address))).code).toBe("signer_mismatch");
  });
  it("Owner exclusion preserved: a keystore holding the tenant Owner's address refuses to load", () => {
    expect(() =>
      keystoreSessionSigner({
        ...ksA,
        expectedAddress: ksA.address,
        policy: policy(vaultA),
        forbiddenAddresses: [ksA.address],
        liveBoundary: boundary(
          tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address }),
          ksA.address,
        ),
      }),
    ).toThrow();
  });
});

describe("Option B: the hosted Claude signer passes the same H2 boundary before EVERY signature", () => {
  /** Counts the boundary's own fresh RPC reads (eth_chainId, eth_getCode, immutables, ...). */
  const counting = () => {
    const inner = rpc();
    const calls: string[] = [];
    return {
      calls,
      rpc: {
        request: (a: { method: string; params?: unknown[] }) => {
          calls.push(a.method);
          return inner.request(a);
        },
      },
    };
  };
  const hosted = (o: { boundary?: boolean; live?: boolean; vault?: Address; rpc?: BoundaryRpc } = {}) => {
    const pk = generatePrivateKey();
    const address = privateKeyToAccount(pk).address;
    const vault = o.vault ?? vaultA;
    const s = hostedSessionSigner(pk, {
      expectedAddress: address,
      policy: { ...policy(vault), ...(o.live === false ? { liveSigningEnabledFor: undefined } : {}) },
      forbiddenAddresses: [ownerA.address],
      ...(o.boundary === false
        ? {}
        : {
            liveBoundary: createLiveSigningBoundary({
              rpc: o.rpc ?? rpc(),
              expectedSigner: address,
              expectation: tenantPolicyVaultExpectation({ vault: vaultA, owner: ownerA.address }),
              timeoutMs: 2000,
            }),
          }),
    });
    return s.account as LocalAccount;
  };

  it("signs a tier-0 pay to the tenant vault, re-reading the chain for each signature", async () => {
    const c = counting();
    const a = hosted({ rpc: c.rpc });
    await expect(a.signTransaction(tx(vaultA))).resolves.toMatch(/^0x/);
    const first = c.calls.length;
    expect(c.calls).toContain("eth_chainId");
    expect(c.calls).toContain("eth_getCode");
    await expect(a.signTransaction(tx(vaultA))).resolves.toMatch(/^0x/);
    expect(c.calls.length).toBe(first * 2); // no cached evidence: the full check runs again
  });
  it("no boundary on Aevum -> boundary_missing, before the key is used", async () => {
    expect((await refusal(hosted({ boundary: false }).signTransaction(tx(vaultA)))).code).toBe(
      "boundary_missing",
    );
  });
  it("live signing not enabled for 44005 -> refused", async () => {
    await expect(hosted({ live: false }).signTransaction(tx(vaultA))).rejects.toBeInstanceOf(
      SigningPolicyViolation,
    );
  });
  it("tampered vault runtime -> code_mismatch", async () => {
    const test = createTestClient({ mode: "anvil", transport: http(rpcUrl) });
    const original = await code(vaultA);
    const b = hexToBytes(original);
    b[100] = (b[100] as number) ^ 0xff;
    await test.setCode({ address: vaultA, bytecode: toHex(b) });
    try {
      expect((await refusal(hosted().signTransaction(tx(vaultA)))).code).toBe("code_mismatch");
    } finally {
      await test.setCode({ address: vaultA, bytecode: original });
    }
  });
  it("another destination than the bound vault -> refused by the pay-only policy before the boundary", async () => {
    await expect(hosted().signTransaction(tx(vaultB))).rejects.toBeInstanceOf(SigningPolicyViolation);
  });
  it("a hosted signer configured for another vault refuses to load", async () => {
    expect((await refusal(() => hosted({ vault: vaultB }))).code).toBe("vault_not_pinned");
  });
});
