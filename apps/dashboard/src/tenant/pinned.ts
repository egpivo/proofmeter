import { policyVaultAbi } from "@proofmeter/shared";
import {
  type Address,
  createPublicClient,
  custom,
  encodeAbiParameters,
  getAddress,
  type Hex,
  hexToBytes,
  isAddress,
  isHex,
  keccak256,
  numberToHex,
  pad,
  stringToHex,
  toHex,
} from "viem";

/** The wallet's request function (an EIP-1193 provider satisfies it). No DOM types: shared with node tests. */
export interface WalletRpc {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

/**
 * D2: the vault identity the Dashboard will let an Owner deploy and fund, PINNED IN THE BUILD. The tenant
 * server is never trusted for the chain, the token (approve spender's counterpart), the registry, the
 * creation code or the vault's runtime: the deploy info it returns is checked against these values, and
 * before every Owner policy transaction the vault is re-verified through the Owner's OWN wallet RPC.
 *
 * These MUST equal the H2 constants (packages/mcp-server signing-boundary AEVUM_POLICY_VAULT_* and
 * POLICY_VAULT_IMMUTABLE_RANGES) and the generated creation code hash; tests/integration
 * dashboard-pinned.test.ts fails on any drift.
 */
export const PINNED_VAULT = Object.freeze({
  chainId: 44005,
  token: "0x456569838f1d43009A91ebA4263147Afd7233483" as Address,
  registry: "0x30a000e602a501AF028249F928a43C5ecBE04EB7" as Address,
  eip712Name: "ProofMeter PolicyVault",
  eip712Version: "1",
  /** POLICY_VAULT_CREATION_CODE_SHA256 (packages/tenant policy-vault-creation.generated.ts; sha256 of the hex text). */
  creationCodeSha256: "b158fd0de678c8d9338e19d7bef315cb456a017243aafbc489bb1d2b7ab55417",
  runtimeLength: 13585,
  maskedRuntimeKeccak: "0x079d8a01975596682d101f3961471142b7b040c68f989644c3787e0e685b2b3e" as Hex,
});

/** PolicyVault immutable byte ranges in the committed runtime (copied from H2; drift-tested). */
export const PINNED_IMMUTABLE_RANGES: Record<string, readonly { start: number; length: number }[]> = {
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

export class PinnedIdentityError extends Error {
  constructor(message: string) {
    super(`${message}. Nothing was sent.`);
    this.name = "PinnedIdentityError";
  }
}

/**
 * sha256 of the 0x-prefixed lower-case hex TEXT, the same definition as POLICY_VAULT_CREATION_CODE_SHA256
 * (scripts/gen-creation-code.mjs hashes the bytecode string).
 */
export async function sha256Hex(data: Hex): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data.toLowerCase()));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Checks the server's deploy info against the pinned identity and returns the values to deploy with,
 * which are ALWAYS the pinned token/registry (the server's are only compared, never used).
 */
export async function pinnedDeployment(d: {
  chainId?: unknown;
  creationCode?: unknown;
  constructorArgs?: { token?: unknown; registry?: unknown };
}): Promise<{ creationCode: Hex; token: Address; registry: Address }> {
  if (d.chainId !== PINNED_VAULT.chainId) throw new PinnedIdentityError("The server named another chain");
  const same = (v: unknown, want: Address) =>
    typeof v === "string" && isAddress(v) && getAddress(v) === getAddress(want);
  if (!same(d.constructorArgs?.token, PINNED_VAULT.token))
    throw new PinnedIdentityError("The server named another token than the pinned tUSD8");
  if (!same(d.constructorArgs?.registry, PINNED_VAULT.registry))
    throw new PinnedIdentityError("The server named another ServiceRegistry than the pinned one");
  if (typeof d.creationCode !== "string" || !isHex(d.creationCode, { strict: true }))
    throw new PinnedIdentityError("The server returned no valid creation code");
  if ((await sha256Hex(d.creationCode)) !== PINNED_VAULT.creationCodeSha256)
    throw new PinnedIdentityError("The server's PolicyVault creation code is not the pinned build");
  return { creationCode: d.creationCode, token: PINNED_VAULT.token, registry: PINNED_VAULT.registry };
}

const EIP712_TYPEHASH = keccak256(
  stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
);
function shortString(s: string): Hex {
  const b = hexToBytes(stringToHex(s));
  const out = new Uint8Array(32);
  out.set(b, 0);
  out[31] = b.length;
  return toHex(out);
}

/** The 32-byte value each immutable must hold for `vault` owned by `owner` under the pinned identity. */
export function pinnedImmutableValues(vault: Address, owner: Address): Record<string, Hex> {
  const word = (a: Address) => pad(getAddress(a).toLowerCase() as Hex, { size: 32 });
  const hashedName = keccak256(stringToHex(PINNED_VAULT.eip712Name));
  const hashedVersion = keccak256(stringToHex(PINNED_VAULT.eip712Version));
  const domain = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [EIP712_TYPEHASH, hashedName, hashedVersion, BigInt(PINNED_VAULT.chainId), getAddress(vault)],
    ),
  );
  return {
    "EIP712._cachedDomainSeparator": domain,
    "EIP712._cachedChainId": numberToHex(PINNED_VAULT.chainId, { size: 32 }),
    "EIP712._cachedThis": word(vault),
    "EIP712._hashedName": hashedName,
    "EIP712._hashedVersion": hashedVersion,
    "EIP712._name": shortString(PINNED_VAULT.eip712Name),
    "EIP712._version": shortString(PINNED_VAULT.eip712Version),
    "PolicyVault.owner": word(owner),
    "PolicyVault.token": word(PINNED_VAULT.token),
    "PolicyVault.registry": word(PINNED_VAULT.registry),
  };
}

/** undefined when `code` is the pinned PolicyVault runtime for (vault, owner); otherwise the reason. */
export function checkPinnedRuntime(
  code: Hex | undefined | null,
  vault: Address,
  owner: Address,
): string | undefined {
  if (!code || code === "0x") return "no contract code at the vault address";
  if (!isHex(code, { strict: true })) return "invalid code returned by the wallet RPC";
  const b = hexToBytes(code);
  if (b.length !== PINNED_VAULT.runtimeLength)
    return "the vault is not the pinned PolicyVault build (length)";
  const masked = b.slice();
  for (const rs of Object.values(PINNED_IMMUTABLE_RANGES))
    for (const r of rs) masked.fill(0, r.start, r.start + r.length);
  if (keccak256(masked) !== PINNED_VAULT.maskedRuntimeKeccak.toLowerCase())
    return "the vault is not the pinned PolicyVault build";
  const values = pinnedImmutableValues(vault, owner);
  for (const [name, rs] of Object.entries(PINNED_IMMUTABLE_RANGES))
    for (const r of rs)
      if (toHex(b.subarray(r.start, r.start + r.length)) !== values[name]?.toLowerCase())
        return `the vault's ${name} is not the expected value`;
  return undefined;
}

/**
 * Re-verifies the vault through the Owner's OWN wallet RPC immediately before an Owner policy transaction:
 * pinned chain, pinned runtime with every immutable (owner = this Owner, pinned token/registry, EIP-712
 * domain bound to this vault and chain), and owner()/token()/registry() as read from the chain.
 */
export async function assertPinnedVault(eth: WalletRpc, vault: Address, owner: Address): Promise<void> {
  const chain = await eth.request({ method: "eth_chainId" });
  if (typeof chain !== "string" || Number.parseInt(chain, 16) !== PINNED_VAULT.chainId)
    throw new PinnedIdentityError(`Your wallet is not on chain ${PINNED_VAULT.chainId}`);
  const code = (await eth.request({ method: "eth_getCode", params: [vault, "latest"] })) as Hex;
  const bad = checkPinnedRuntime(code, vault, owner);
  if (bad) throw new PinnedIdentityError(`Vault check failed: ${bad}`);
  const c = createPublicClient({ transport: custom(eth) });
  const v = { address: vault, abi: policyVaultAbi } as const;
  const [o, t, r] = await Promise.all([
    c.readContract({ ...v, functionName: "owner" }),
    c.readContract({ ...v, functionName: "token" }),
    c.readContract({ ...v, functionName: "registry" }),
  ]);
  if (getAddress(o) !== getAddress(owner))
    throw new PinnedIdentityError("The vault's owner() is not your wallet");
  if (getAddress(t) !== getAddress(PINNED_VAULT.token))
    throw new PinnedIdentityError("The vault's token() is not the pinned tUSD8");
  if (getAddress(r) !== getAddress(PINNED_VAULT.registry))
    throw new PinnedIdentityError("The vault's registry() is not the pinned ServiceRegistry");
}
