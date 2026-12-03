import { AEVUM_CHAIN_ID } from "@proofmeter/shared";
import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  hexToBytes,
  isAddress,
  isAddressEqual,
  keccak256,
  numberToHex,
  pad,
  stringToHex,
  type TransactionSerializable,
  toHex,
} from "viem";

/**
 * H2 signing boundary for live (Aevum 44005) signatures.
 *
 * Immediately before every live signature the keystore signer calls {@link LiveSigningBoundary.check},
 * which re-establishes, with no caching, that:
 *   1. the RPC's actual eth_chainId is 44005 (fresh call, bounded by a timeout),
 *   2. the transaction's own EIP-155 chainId is 44005 and equals the RPC value,
 *   3. `to` is the PolicyVault pinned by the committed deployment record (never config or a Provider),
 *   4. eth_getCode(vault) is the expected runtime: the masked keccak matches the committed value and every
 *      Solidity immutable holds the value derived from the deployment record,
 *   5. the signer address is the session address bound for this runtime.
 * Any unavailable, inconsistent or unknown evidence throws a typed {@link SigningBoundaryRefusal} before
 * the key is used. After signing, the signer additionally recovers the address from the signed bytes.
 */

/** Base class for every refusal of the session signer (re-exported from keystore-signer). */
export class SigningPolicyViolation extends Error {
  constructor(readonly rule: string) {
    super(`signing refused by policy: ${rule}`);
  }
}

export type BoundaryRefusalCode =
  | "boundary_missing"
  | "rpc_unavailable"
  | "rpc_invalid_response"
  | "rpc_chain_mismatch"
  | "tx_chain_mismatch"
  | "vault_not_pinned"
  | "code_missing"
  | "code_mismatch"
  | "immutable_mismatch"
  | "signer_mismatch";

/** Typed, machine-readable refusal. Thrown before any signature exists (except `signer_mismatch` on recovery, where the signed bytes are discarded). */
export class SigningBoundaryRefusal extends SigningPolicyViolation {
  readonly code: BoundaryRefusalCode;
  readonly detail: string | undefined;
  constructor(code: BoundaryRefusalCode, detail?: string) {
    super(`boundary:${code}${detail ? ` (${detail})` : ""}`);
    this.name = "SigningBoundaryRefusal";
    this.code = code;
    this.detail = detail;
  }
  toJSON() {
    return { error: "signing_boundary_refusal", code: this.code, detail: this.detail };
  }
}

export interface ImmutableExpectation {
  name: string;
  /** Byte ranges in the deployed runtime (from deployedBytecode.immutableReferences). */
  ranges: readonly { start: number; length: number }[];
  /** Expected 32-byte word for this immutable on the pinned deployment. */
  value: Hex;
}

/** Expected runtime identity of one deployed PolicyVault. Mirrors deployments/aevum-testnet.runtime.json. */
export interface RuntimeExpectation {
  chainId: number;
  address: Address;
  runtimeLength: number;
  /** keccak256 of the runtime with every immutable range zeroed; the CBOR metadata tail is compared exactly. */
  maskedRuntimeKeccak: Hex;
  immutables: readonly ImmutableExpectation[];
}

/** Values that fill PolicyVault's immutables for one deployment. */
export interface PolicyVaultImmutableInputs {
  chainId: number;
  vault: Address;
  owner: Address;
  token: Address;
  registry: Address;
  eip712Name: string;
  eip712Version: string;
}

/**
 * PolicyVault immutable layout (solc 0.8.24, optimizer 200, shanghai, bytecodeHash ipfs) — from
 * contracts/out/PolicyVault.sol/PolicyVault.json deployedBytecode.immutableReferences. The test
 * `runtime expectation` recomputes this from the local Foundry build and the deployment record.
 */
export const POLICY_VAULT_IMMUTABLE_RANGES: Record<string, readonly { start: number; length: number }[]> = {
  "EIP712._cachedDomainSeparator": [{ start: 8228, length: 32 }],
  "EIP712._cachedChainId": [{ start: 8186, length: 32 }],
  "EIP712._cachedThis": [{ start: 8144, length: 32 }],
  "EIP712._hashedName": [{ start: 8309, length: 32 }],
  "EIP712._hashedVersion": [{ start: 8349, length: 32 }],
  "EIP712._name": [{ start: 7987, length: 32 }],
  "EIP712._version": [{ start: 8031, length: 32 }],
  "PolicyVault.owner": [
    { start: 1143, length: 32 },
    { start: 2688, length: 32 },
    { start: 5338, length: 32 },
  ],
  "PolicyVault.token": [
    1577, 1911, 2082, 2210, 2284, 2412, 3708, 3855, 3975, 4050, 4178, 6164, 6410, 6559, 6679, 6741, 6890,
  ].map((start) => ({ start, length: 32 })),
  "PolicyVault.registry": [
    { start: 743, length: 32 },
    { start: 8549, length: 32 },
  ],
};

const EIP712_TYPEHASH = keccak256(
  stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
);

/** OpenZeppelin ShortStrings.toShortString: UTF-8 bytes left-aligned, length in the lowest byte. */
function shortString(s: string): Hex {
  const b = hexToBytes(stringToHex(s));
  if (b.length > 31)
    throw new Error("EIP-712 name/version longer than 31 bytes is stored in storage, not immutables");
  const out = new Uint8Array(32);
  out.set(b, 0);
  out[31] = b.length;
  return toHex(out);
}

/** The 32-byte value each PolicyVault immutable must hold for the given deployment. */
export function policyVaultImmutableValues(i: PolicyVaultImmutableInputs): Record<string, Hex> {
  const word = (a: Address) => pad(getAddress(a).toLowerCase() as Hex, { size: 32 });
  const hashedName = keccak256(stringToHex(i.eip712Name));
  const hashedVersion = keccak256(stringToHex(i.eip712Version));
  const domain = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [EIP712_TYPEHASH, hashedName, hashedVersion, BigInt(i.chainId), getAddress(i.vault)],
    ),
  );
  return {
    "EIP712._cachedDomainSeparator": domain,
    "EIP712._cachedChainId": numberToHex(i.chainId, { size: 32 }),
    "EIP712._cachedThis": word(i.vault),
    "EIP712._hashedName": hashedName,
    "EIP712._hashedVersion": hashedVersion,
    "EIP712._name": shortString(i.eip712Name),
    "EIP712._version": shortString(i.eip712Version),
    "PolicyVault.owner": word(i.owner),
    "PolicyVault.token": word(i.token),
    "PolicyVault.registry": word(i.registry),
  };
}

/** Builds an expectation for a PolicyVault deployment from the committed masked hash and its inputs. */
export function policyVaultExpectation(
  i: PolicyVaultImmutableInputs,
  build: { runtimeLength: number; maskedRuntimeKeccak: Hex },
): RuntimeExpectation {
  const values = policyVaultImmutableValues(i);
  return {
    chainId: i.chainId,
    address: getAddress(i.vault),
    runtimeLength: build.runtimeLength,
    maskedRuntimeKeccak: build.maskedRuntimeKeccak,
    immutables: Object.entries(POLICY_VAULT_IMMUTABLE_RANGES).map(([name, ranges]) => ({
      name,
      ranges,
      value: values[name] as Hex,
    })),
  };
}

/** Zeroes the given byte ranges and returns keccak256 of the result. */
export function maskedKeccak(code: Hex, ranges: readonly { start: number; length: number }[]): Hex {
  const b = hexToBytes(code);
  for (const r of ranges) b.fill(0, r.start, r.start + r.length);
  return keccak256(b);
}

/** Returns undefined when `code` is the expected runtime, else a refusal describing the first difference. */
export function verifyRuntimeCode(
  code: Hex | undefined | null,
  e: RuntimeExpectation,
): SigningBoundaryRefusal | undefined {
  if (!code || code === "0x") return new SigningBoundaryRefusal("code_missing", `no code at ${e.address}`);
  if (!/^0x([0-9a-fA-F]{2})*$/.test(code))
    return new SigningBoundaryRefusal("rpc_invalid_response", "eth_getCode");
  const b = hexToBytes(code);
  if (b.length !== e.runtimeLength)
    return new SigningBoundaryRefusal(
      "code_mismatch",
      `runtime length ${b.length}, expected ${e.runtimeLength}`,
    );
  const ranges = e.immutables.flatMap((i) => i.ranges);
  if (maskedKeccak(code, ranges) !== e.maskedRuntimeKeccak.toLowerCase())
    return new SigningBoundaryRefusal("code_mismatch", "masked runtime keccak differs");
  for (const i of e.immutables)
    for (const r of i.ranges)
      if (toHex(b.subarray(r.start, r.start + r.length)) !== i.value.toLowerCase())
        return new SigningBoundaryRefusal("immutable_mismatch", `${i.name} at byte ${r.start}`);
  return undefined;
}

/**
 * Committed Aevum identity. MUST equal deployments/aevum-testnet.json (vault, owner, constructor args,
 * EIP-712 domain) and deployments/aevum-testnet.runtime.json (length, masked keccak); a test asserts both.
 */
export const AEVUM_POLICY_VAULT_BUILD = {
  runtimeLength: 13585,
  maskedRuntimeKeccak: "0x079d8a01975596682d101f3961471142b7b040c68f989644c3787e0e685b2b3e" as Hex,
} as const;

export const AEVUM_POLICY_VAULT_INPUTS: PolicyVaultImmutableInputs = {
  chainId: AEVUM_CHAIN_ID,
  vault: "0xc94a9A0CEDA9e43FFbc686b5212dB74791D847A0",
  owner: "0x2C58AfB04FD526618F06006C39EE5923b546C716",
  token: "0x456569838f1d43009A91ebA4263147Afd7233483",
  registry: "0x30a000e602a501AF028249F928a43C5ecBE04EB7",
  eip712Name: "ProofMeter PolicyVault",
  eip712Version: "1",
};

export const AEVUM_POLICY_VAULT_EXPECTATION: RuntimeExpectation = Object.freeze(
  policyVaultExpectation(AEVUM_POLICY_VAULT_INPUTS, AEVUM_POLICY_VAULT_BUILD),
);

/** A reviewer's own PolicyVault, as recorded by the verified Tenant Registry (never model or Provider input). */
export interface TenantVaultIdentity {
  vault: Address;
  /** The tenant's proven Owner wallet; must be the vault's `owner` immutable (its deployer). */
  owner: Address;
}

/**
 * H2 expectation for a tenant's PolicyVault. Only `vault` and `owner` vary; the chain, tUSD8, the
 * ServiceRegistry, the EIP-712 name/version and the committed build (runtime length + masked keccak) are
 * fixed to the committed Aevum deployment. Every signature still re-checks eth_chainId, the masked
 * runtime and EVERY immutable (owner, token, registry, cachedThis, cachedChainId, domain separator), so a
 * vault deployed from other code, with another token or registry, or owned by anyone else is refused.
 */
export function tenantPolicyVaultExpectation(t: TenantVaultIdentity): RuntimeExpectation {
  if (!isAddress(t.vault) || !isAddress(t.owner)) throw new Error("tenant vault and owner must be addresses");
  const vault = getAddress(t.vault);
  const owner = getAddress(t.owner);
  const zero = "0x0000000000000000000000000000000000000000";
  if (vault === zero || owner === zero) throw new Error("tenant vault and owner must be non-zero");
  if (vault === owner) throw new Error("tenant vault and owner must differ");
  return Object.freeze(
    policyVaultExpectation(
      {
        chainId: AEVUM_POLICY_VAULT_INPUTS.chainId,
        token: AEVUM_POLICY_VAULT_INPUTS.token,
        registry: AEVUM_POLICY_VAULT_INPUTS.registry,
        eip712Name: AEVUM_POLICY_VAULT_INPUTS.eip712Name,
        eip712Version: AEVUM_POLICY_VAULT_INPUTS.eip712Version,
        vault,
        owner,
      },
      AEVUM_POLICY_VAULT_BUILD,
    ),
  );
}

/** Minimal EIP-1193 style request function (a viem client's `request` satisfies it). */
export interface BoundaryRpc {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface LiveSigningBoundaryOptions {
  rpc: BoundaryRpc;
  /** The session address bound for this runtime (PROOFMETER_SESSION_ADDRESS), set independently of the keystore. */
  expectedSigner: Address;
  /** Defaults to the committed Aevum expectation. Only tests pass anything else. */
  expectation?: RuntimeExpectation;
  /** Per-RPC-call timeout in ms (default 5000). */
  timeoutMs?: number;
}

export interface LiveSigningBoundary {
  readonly expectation: RuntimeExpectation;
  readonly expectedSigner: Address;
  /** Runs every H2 check fresh. Resolves only if all evidence is present and consistent. */
  check(tx: TransactionSerializable, signer: Address): Promise<void>;
}

export function createLiveSigningBoundary(o: LiveSigningBoundaryOptions): LiveSigningBoundary {
  const expectation = o.expectation ?? AEVUM_POLICY_VAULT_EXPECTATION;
  const expectedSigner = getAddress(o.expectedSigner);
  const timeoutMs = o.timeoutMs ?? 5000;

  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        o.rpc.request({ method, params }),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } catch (e) {
      throw new SigningBoundaryRefusal(
        "rpc_unavailable",
        `${method}: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return Object.freeze({
    expectation,
    expectedSigner,
    async check(tx: TransactionSerializable, signer: Address) {
      // local evidence first: nothing here needs the network
      if (tx.chainId !== AEVUM_CHAIN_ID || tx.chainId !== expectation.chainId)
        throw new SigningBoundaryRefusal("tx_chain_mismatch", `transaction chainId ${tx.chainId ?? "unset"}`);
      if (!tx.to || !isAddress(tx.to) || !isAddressEqual(tx.to, expectation.address))
        throw new SigningBoundaryRefusal("vault_not_pinned", `to ${tx.to ?? "unset"}`);
      if (!isAddress(signer) || !isAddressEqual(signer, expectedSigner))
        throw new SigningBoundaryRefusal(
          "signer_mismatch",
          "keystore address is not the bound session address",
        );

      // fresh chain identity, never cached
      const rawChain = await call("eth_chainId", []);
      if (typeof rawChain !== "string" || !/^0x[0-9a-fA-F]+$/.test(rawChain))
        throw new SigningBoundaryRefusal("rpc_invalid_response", "eth_chainId");
      const rpcChain = Number(BigInt(rawChain));
      if (rpcChain !== AEVUM_CHAIN_ID || rpcChain !== expectation.chainId)
        throw new SigningBoundaryRefusal("rpc_chain_mismatch", `rpc reports ${rpcChain}`);
      if (tx.chainId !== rpcChain)
        throw new SigningBoundaryRefusal("tx_chain_mismatch", `transaction ${tx.chainId} vs rpc ${rpcChain}`);

      // deployment identity of the pinned vault
      const code = await call("eth_getCode", [expectation.address, "latest"]);
      if (code !== null && code !== undefined && typeof code !== "string")
        throw new SigningBoundaryRefusal("rpc_invalid_response", "eth_getCode");
      const bad = verifyRuntimeCode(code as Hex | null | undefined, expectation);
      if (bad) throw bad;
    },
  });
}
