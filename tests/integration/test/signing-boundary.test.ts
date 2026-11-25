/**
 * H2 signing boundary regression tests. Anvil (--chain-id 44005 / 31337), mocked transports and
 * ephemeral test keys only: no real keystore, password, RPC or Aevum access.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AEVUM_POLICY_VAULT_EXPECTATION,
  AEVUM_POLICY_VAULT_INPUTS,
  type BoundaryRpc,
  createLiveSigningBoundary,
  keystoreSessionSigner,
  type LiveSigningBoundary,
  policyVaultExpectation,
  type RuntimeExpectation,
  SigningBoundaryRefusal,
  type SigningPolicy,
  SigningPolicyViolation,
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
  erc20Abi,
  type Hex,
  hexToBytes,
  http,
  type LocalAccount,
  parseEther,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeExpectation, EXPECTATION_FILE, RECORD, verifyCode } from "../scripts/runtime-expectation.ts";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const PINNED = AEVUM_POLICY_VAULT_EXPECTATION.address;
const OTHER: Address = "0x00000000000000000000000000000000DeaDBeef";

const committed = JSON.parse(readFileSync(EXPECTATION_FILE, "utf8"));
const record = JSON.parse(readFileSync(RECORD, "utf8"));

/** Aevum runtime rebuilt offline: local Foundry build + committed Aevum immutable values. */
function aevumRuntime(): Hex {
  const b = hexToBytes(artifactRuntime());
  for (const i of AEVUM_POLICY_VAULT_EXPECTATION.immutables)
    for (const r of i.ranges) b.set(hexToBytes(i.value), r.start);
  return toHex(b);
}
function artifactRuntime(): Hex {
  const j = JSON.parse(readFileSync(resolve(ROOT, "contracts/out/PolicyVault.sol/PolicyVault.json"), "utf8"));
  return j.deployedBytecode.object as Hex;
}
function flipByte(code: Hex, at: number): Hex {
  const b = hexToBytes(code);
  b[at] = (b[at] as number) ^ 0xff;
  return toHex(b);
}

const payData = (amount = 10_000n, att: Record<string, unknown> = ZERO_ATTESTATION) =>
  encodeFunctionData({
    abi: policyVaultAbi,
    functionName: "pay",
    // biome-ignore lint/suspicious/noExplicitAny: tests build deliberately bad attestations
    args: [DEMO_SERVICE_ID, `0x${"22".repeat(32)}`, amount, 1, att as any, "0x"],
  });
const liveTx = (o: Record<string, unknown> = {}) =>
  ({
    chainId: 44005,
    to: PINNED,
    data: payData(),
    gas: 250_000n,
    gasPrice: 1_000_000_000n,
    nonce: 0,
    type: "legacy",
    ...o,
  }) as never;
const policy = (o: Partial<SigningPolicy> = {}): SigningPolicy => ({
  chainId: 44005,
  vault: PINNED,
  maxAmountRaw: 10_000n,
  maxFeeWei: 2n * 10n ** 15n,
  liveSigningEnabledFor: 44005,
  ...o,
});

/** Wraps an RPC, recording every method and letting a test override responses. */
function recording(inner: BoundaryRpc, override?: (method: string, n: number) => unknown) {
  const calls: string[] = [];
  const rpc: BoundaryRpc = {
    async request(a) {
      calls.push(a.method);
      const v = override?.(a.method, calls.filter((m) => m === a.method).length);
      if (v instanceof Error) throw v;
      if (v !== undefined) return v;
      return inner.request(a);
    },
  };
  return { rpc, calls };
}
const rpcOf = (url: string): BoundaryRpc => {
  const c = createPublicClient({ transport: http(url, { retryCount: 0 }) });
  return { request: (a) => c.request(a as never) };
};
/** A fully mocked transport: chain id and code are whatever the test says. */
const mockRpc = (chainId: number | (() => unknown), code: unknown): BoundaryRpc => ({
  async request({ method }) {
    if (method === "eth_chainId")
      return typeof chainId === "function" ? chainId() : `0x${chainId.toString(16)}`;
    if (method === "eth_getCode") return typeof code === "function" ? code() : code;
    throw new Error(`unexpected ${method}`);
  },
});

async function expectRefusal(p: Promise<unknown> | (() => unknown), code: string) {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err, `expected refusal ${code}`).toBeInstanceOf(SigningBoundaryRefusal);
  expect((err as SigningBoundaryRefusal).code).toBe(code);
  expect(err).toBeInstanceOf(SigningPolicyViolation);
  expect(JSON.parse(JSON.stringify(err))).toMatchObject({ error: "signing_boundary_refusal", code });
}

let dir: string;
let ks: ReturnType<typeof writeEphemeralKeystore>;
let anvil44005: Anvil;
let anvil31337: Anvil;
let localVault: Address;
let localExpectation: RuntimeExpectation;

const signerWith = (boundary: LiveSigningBoundary | undefined, p: SigningPolicy = policy()) =>
  keystoreSessionSigner({
    ...ks,
    expectedAddress: ks.address,
    policy: p,
    forbiddenAddresses: [],
    ...(boundary ? { liveBoundary: boundary } : {}),
  });
const acct = (s: ReturnType<typeof signerWith>) => s.account as LocalAccount;
const boundaryFor = (rpc: BoundaryRpc, o: { expectation?: RuntimeExpectation; signer?: Address } = {}) =>
  createLiveSigningBoundary({
    rpc,
    expectedSigner: o.signer ?? ks.address,
    timeoutMs: 1000,
    ...(o.expectation ? { expectation: o.expectation } : {}),
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pm-h2-"));
  ks = writeEphemeralKeystore(dir);
  anvil44005 = await startAnvil({ chainId: 44005 });
  anvil31337 = await startAnvil({ chainId: 31337 });
  const chain = chainFor({ chainId: 44005, name: "anvil-44005", rpcUrl: anvil44005.rpcUrl });
  const pub = createPublicClient({ chain, transport: http(anvil44005.rpcUrl) });
  const test = createTestClient({ chain, mode: "anvil", transport: http(anvil44005.rpcUrl) });
  const owner: Account = privateKeyToAccount(generatePrivateKey());
  await test.setBalance({ address: owner.address, value: parseEther("10") });
  const w = createWalletClient({ account: owner, chain, transport: http(anvil44005.rpcUrl) });
  const deploy = async (a: ReturnType<typeof artifact>, args: unknown[] = []) => {
    const hash = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (!r.contractAddress) throw new Error("deploy failed");
    return r.contractAddress;
  };
  const token = await deploy(artifact("Tokens.sol", "MockUSD8"));
  const registry = await deploy(artifact("ServiceRegistry.sol", "ServiceRegistry"));
  localVault = await deploy(artifact("PolicyVault.sol", "PolicyVault"), [token, registry]);
  // the local deployment's immutables differ from Aevum's; same build, so the same masked hash
  localExpectation = policyVaultExpectation(
    {
      ...AEVUM_POLICY_VAULT_INPUTS,
      chainId: 44005,
      vault: localVault,
      owner: owner.address,
      token,
      registry,
    },
    { runtimeLength: committed.runtimeLength, maskedRuntimeKeccak: committed.maskedRuntimeKeccak },
  );
  // the exact Aevum runtime (committed values) placed at the pinned address on both local chains
  for (const url of [anvil44005.rpcUrl, anvil31337.rpcUrl])
    await createTestClient({ mode: "anvil", transport: http(url) }).setCode({
      address: PINNED,
      bytecode: aevumRuntime(),
    });
}, 120_000);

afterAll(async () => {
  await anvil44005?.stop();
  await anvil31337?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("committed runtime expectation", () => {
  it("recomputes from the local Foundry build and equals deployments/aevum-testnet.runtime.json", () => {
    expect(computeExpectation()).toEqual(committed);
  });
  it("the signer's embedded Aevum expectation equals the committed files", () => {
    const e = AEVUM_POLICY_VAULT_EXPECTATION;
    expect(e.address).toBe(record.contracts.PolicyVault.address);
    expect(e.chainId).toBe(record.chainId);
    expect(AEVUM_POLICY_VAULT_INPUTS.owner).toBe(record.contracts.PolicyVault.owner);
    expect([AEVUM_POLICY_VAULT_INPUTS.token, AEVUM_POLICY_VAULT_INPUTS.registry]).toEqual(
      record.contracts.PolicyVault.constructorArgs,
    );
    expect(AEVUM_POLICY_VAULT_INPUTS.eip712Name).toBe(record.contracts.PolicyVault.eip712Domain.name);
    expect(AEVUM_POLICY_VAULT_INPUTS.eip712Version).toBe(record.contracts.PolicyVault.eip712Domain.version);
    expect(e.runtimeLength).toBe(committed.runtimeLength);
    expect(e.maskedRuntimeKeccak).toBe(committed.maskedRuntimeKeccak);
    const byName = (xs: { name: string; ranges: unknown; value: string }[]) =>
      Object.fromEntries(xs.map((x) => [x.name, { ranges: x.ranges, value: x.value }]));
    expect(byName(e.immutables as never)).toEqual(byName(committed.immutables));
  });
  it("the rebuilt Aevum runtime matches by both matchers; one flipped byte does not", () => {
    expect(verifyRuntimeCode(aevumRuntime(), AEVUM_POLICY_VAULT_EXPECTATION)).toBeUndefined();
    expect(verifyCode(aevumRuntime(), committed)).toEqual([]);
    const meta = committed.runtimeLength - 10; // inside the CBOR metadata tail: compared exactly
    expect(verifyRuntimeCode(flipByte(aevumRuntime(), meta), AEVUM_POLICY_VAULT_EXPECTATION)?.code).toBe(
      "code_mismatch",
    );
    expect(verifyCode(flipByte(aevumRuntime(), meta), committed)).not.toEqual([]);
  });
});

describe("H2 boundary: passes", () => {
  it("correct chain and committed Aevum deployment (anvil 44005, Aevum runtime at the pinned address)", async () => {
    const { rpc, calls } = recording(rpcOf(anvil44005.rpcUrl));
    const raw = await acct(signerWith(boundaryFor(rpc))).signTransaction(liveTx());
    expect(raw).toMatch(/^0x/);
    expect(calls).toEqual(["eth_chainId", "eth_getCode"]);
  });
  it("correct chain and a real local PolicyVault deployment with its own immutables", async () => {
    const b = boundaryFor(rpcOf(anvil44005.rpcUrl), { expectation: localExpectation });
    const s = signerWith(b, policy({ vault: localVault }));
    await expect(acct(s).signTransaction(liveTx({ to: localVault }))).resolves.toMatch(/^0x/);
  });
  it("the committed Aevum expectation through a mocked eth_getCode", async () => {
    await expect(
      acct(signerWith(boundaryFor(mockRpc(44005, aevumRuntime())))).signTransaction(liveTx()),
    ).resolves.toMatch(/^0x/);
  });
});

describe("H2 boundary: refusals (typed, before signing)", () => {
  it("wrong RPC chain id (mocked eth_chainId)", async () => {
    await expectRefusal(
      acct(signerWith(boundaryFor(mockRpc(1, aevumRuntime())))).signTransaction(liveTx()),
      "rpc_chain_mismatch",
    );
  });
  it("configured chain 44005 but the actual RPC is a 31337 anvil serving the same code", async () => {
    await expectRefusal(
      acct(signerWith(boundaryFor(rpcOf(anvil31337.rpcUrl)))).signTransaction(liveTx()),
      "rpc_chain_mismatch",
    );
  });
  it("malformed eth_chainId response", async () => {
    await expectRefusal(
      acct(signerWith(boundaryFor(mockRpc(() => 44005, aevumRuntime())))).signTransaction(liveTx()),
      "rpc_invalid_response",
    );
  });
  it("wrong transaction chain id (boundary check, independent of the policy check)", async () => {
    const b = boundaryFor(mockRpc(44005, aevumRuntime()));
    await expectRefusal(b.check(liveTx({ chainId: 31337 }), ks.address), "tx_chain_mismatch");
    await expectRefusal(b.check(liveTx({ chainId: undefined }), ks.address), "tx_chain_mismatch");
  });
  it("wrong vault: configured vault differs from the pinned record (refused at load) or tx.to differs", async () => {
    const b = boundaryFor(mockRpc(44005, aevumRuntime()));
    await expectRefusal(() => signerWith(b, policy({ vault: OTHER })), "vault_not_pinned");
    await expectRefusal(b.check(liveTx({ to: OTHER }), ks.address), "vault_not_pinned");
  });
  it("missing deployed code (fresh pinned address on anvil, and mocked 0x / null)", async () => {
    const empty = createLiveSigningBoundary({
      rpc: rpcOf(anvil44005.rpcUrl),
      expectedSigner: ks.address,
      expectation: { ...AEVUM_POLICY_VAULT_EXPECTATION, address: OTHER },
    });
    await expectRefusal(empty.check(liveTx({ to: OTHER }), ks.address), "code_missing");
    for (const code of ["0x", null])
      await expectRefusal(
        acct(signerWith(boundaryFor(mockRpc(44005, code)))).signTransaction(liveTx()),
        "code_missing",
      );
  });
  it("mismatched deployed code: flipped opcode byte, truncated runtime, other deployment's immutables", async () => {
    const s = (code: Hex) => acct(signerWith(boundaryFor(mockRpc(44005, code)))).signTransaction(liveTx());
    await expectRefusal(s(flipByte(aevumRuntime(), 100)), "code_mismatch");
    await expectRefusal(s(aevumRuntime().slice(0, -2) as Hex), "code_mismatch");
    // the real local deployment (different owner/token/registry/this) under the committed Aevum expectation
    const local = await createPublicClient({ transport: http(anvil44005.rpcUrl) }).getCode({
      address: localVault,
    });
    await expectRefusal(s(local as Hex), "immutable_mismatch");
    // the same anvil code at the pinned address but with one immutable changed
    const at = (AEVUM_POLICY_VAULT_EXPECTATION.immutables[0]?.ranges[0]?.start as number) + 31;
    await expectRefusal(s(flipByte(aevumRuntime(), at)), "immutable_mismatch");
  });
  it("RPC unavailable immediately before signing: error, timeout, dead endpoint", async () => {
    const down = recording(rpcOf(anvil44005.rpcUrl), (m) =>
      m === "eth_getCode" ? new Error("ECONNRESET") : undefined,
    );
    await expectRefusal(acct(signerWith(boundaryFor(down.rpc))).signTransaction(liveTx()), "rpc_unavailable");
    const hang: BoundaryRpc = { request: () => new Promise(() => {}) };
    const b = createLiveSigningBoundary({ rpc: hang, expectedSigner: ks.address, timeoutMs: 50 });
    await expectRefusal(acct(signerWith(b)).signTransaction(liveTx()), "rpc_unavailable");
    await expectRefusal(
      acct(signerWith(boundaryFor(rpcOf("http://127.0.0.1:1")))).signTransaction(liveTx()),
      "rpc_unavailable",
    );
  });
  it("chain changes between startup and signing: first signature OK, second refused (no cached check)", async () => {
    const { rpc, calls } = recording(rpcOf(anvil44005.rpcUrl), (m, n) =>
      m === "eth_chainId" && n >= 2 ? "0x7a69" : undefined,
    );
    const a = acct(signerWith(boundaryFor(rpc)));
    await expect(a.signTransaction(liveTx())).resolves.toMatch(/^0x/);
    await expectRefusal(a.signTransaction(liveTx({ nonce: 1 })), "rpc_chain_mismatch");
    expect(calls.filter((c) => c === "eth_chainId")).toHaveLength(2);
  });
  it("signer identity mismatch: keystore key is not the session address bound for this runtime", async () => {
    const { rpc, calls } = recording(mockRpc(44005, aevumRuntime()));
    const b = boundaryFor(rpc, { signer: privateKeyToAccount(generatePrivateKey()).address });
    await expectRefusal(acct(signerWith(b)).signTransaction(liveTx()), "signer_mismatch");
    expect(calls).toEqual([]); // refused before any RPC, before any signature
  });
  it("live signing enabled without a boundary is refused", async () => {
    await expectRefusal(acct(signerWith(undefined)).signTransaction(liveTx()), "boundary_missing");
  });
});

describe("H2 boundary keeps every existing restriction", () => {
  it("prohibited operations stay prohibited (and are refused before the boundary queries the RPC)", async () => {
    const { rpc, calls } = recording(mockRpc(44005, aevumRuntime()));
    const a = acct(signerWith(boundaryFor(rpc)));
    const refused = async (p: Promise<unknown>, msg: string) => {
      await expect(p).rejects.toThrow(SigningPolicyViolation);
      await expect(p).rejects.toThrow(msg);
    };
    await refused(a.signMessage({ message: "hi" }), "message signing");
    await refused(
      a.signTypedData({ types: {}, primaryType: "EIP712Domain", domain: {}, message: {} } as never),
      "typed-data signing",
    );
    await refused(a.signTransaction(liveTx({ value: 1n })), "native value");
    await refused(a.signTransaction(liveTx({ data: payData(10_001n) })), "amount must be");
    await refused(a.signTransaction(liveTx({ gas: 3_000_000n })), "fee above");
    await refused(
      a.signTransaction(liveTx({ data: payData(10_000n, { ...ZERO_ATTESTATION, tier: 1 }) })),
      "tier-0",
    );
    await refused(
      a.signTransaction(
        liveTx({ data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [OTHER, 1n] }) }),
      ),
      "only PolicyVault.pay",
    );
    await refused(
      a.signTransaction(liveTx({ type: "eip7702", authorizationList: [{}] })),
      "transaction type",
    );
    await refused(a.signTransaction(liveTx({ to: OTHER })), "destination");
    await refused(a.signTransaction(liveTx({ chainId: 31337 })), "only signs on chain 44005");
    expect(calls).toEqual([]);
  });
  it("live signing stays disabled by default even with a healthy boundary", async () => {
    const a = acct(
      signerWith(boundaryFor(mockRpc(44005, aevumRuntime())), policy({ liveSigningEnabledFor: undefined })),
    );
    await expect(a.signTransaction(liveTx())).rejects.toThrow("not enabled");
  });
});
