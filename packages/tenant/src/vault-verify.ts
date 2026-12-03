import { type RuntimeExpectation, type TenantVaultIdentity, verifyRuntimeCode } from "@proofmeter/mcp-server";
import { policyVaultAbi } from "@proofmeter/shared";
import { type Address, getAddress, type Hex, isAddressEqual, isHash, type PublicClient } from "viem";
import { RegistryError } from "./registry.js";

/** Production: tenantPolicyVaultExpectation (fixed Aevum chain/token/registry/build). Tests inject a fixture variant. */
export type ExpectationFor = (t: TenantVaultIdentity) => RuntimeExpectation;

export interface VerifiedDeployment {
  vaultAddress: Address;
  deployTx: Hex;
  deployBlock: bigint;
  /** Canonical hash of the deployment block when it was verified final (T5). */
  deployBlockHash: Hex;
  owner: Address;
}

/**
 * T5 deployment finality. The deployment block must be at or below EVERY applicable bound:
 *  - the first block tag in `tags` the RPC supports ("finalized", then "safe"), and
 *  - head - (confirmations - 1), an explicit confirmation floor that also protects against an RPC that
 *    aliases "finalized" to "latest".
 * If no tag is supported the confirmation floor alone applies.
 */
export interface FinalityPolicy {
  tags: ReadonlyArray<"finalized" | "safe">;
  confirmations: number;
}
export const DEFAULT_FINALITY: FinalityPolicy = { tags: ["finalized", "safe"], confirmations: 12 };

/**
 * True only when an RPC error says the block TAG itself is unsupported (a JSON-RPC error object with
 * method-not-found / invalid-params / unknown-block semantics). Timeouts, HTTP 429/5xx, rate limits and any
 * other transport failure are NOT "unsupported": T5 must never fall back to a weaker rule because the RPC
 * could not answer. Mirrored by apps/dashboard/src/tenant/finality.ts (an integration test checks parity).
 */
export function isUnsupportedBlockTagError(e: unknown): boolean {
  // Walk the WHOLE cause chain: any HTTP status anywhere (429, 503, ...) means transport trouble, never
  // evidence about the tag. Otherwise only the INNERMOST JSON-RPC error object (numeric code) is judged,
  // by its explicit text alone; a code by itself (-32601 / -32602) is never evidence.
  let innermost: { details?: unknown; message?: unknown } | undefined;
  for (let cur: unknown = e, depth = 0; cur && typeof cur === "object"; depth++) {
    if (depth >= 16) return false; // pathological chain: no decision
    const x = cur as {
      code?: unknown;
      status?: unknown;
      details?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (x.status !== undefined) return false;
    if (typeof x.code === "number") innermost = x;
    cur = x.cause;
  }
  if (!innermost) return false;
  const text = `${typeof innermost.details === "string" ? innermost.details : ""} ${typeof innermost.message === "string" ? innermost.message : ""}`;
  return UNSUPPORTED_TAG_TEXT.test(text);
}
/** Explicit "this block tag is not supported" wording only. "block not found", "invalid params" etc. are not. */
const UNSUPPORTED_TAG_TEXT =
  /\b(unsupported|not supported)\b.*\b(block tag|finalized|safe)\b|\b(block tag|finalized|safe)\b.*\b(unsupported|not supported)\b|\binvalid block tag\b/i;

/** The chain could not answer consistently: retry later, never decide (maps to HTTP 503). */
export class ChainUnavailableError extends RegistryError {
  constructor(detail: string) {
    super("chain_unavailable", detail);
  }
}

export async function finalBlock(
  client: PublicClient,
  p: FinalityPolicy = DEFAULT_FINALITY,
): Promise<{ number: bigint; source: string }> {
  if (!Number.isInteger(p.confirmations) || p.confirmations < 1)
    throw new Error("finality confirmations must be a positive integer");
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const floor = head - BigInt(p.confirmations - 1);
  for (const tag of p.tags) {
    let n: bigint | null | undefined;
    try {
      n = (await client.getBlock({ blockTag: tag })).number;
    } catch (e) {
      // only an explicitly unsupported tag may fall through; a transient failure is never a weaker rule
      if (isUnsupportedBlockTagError(e)) continue;
      throw new ChainUnavailableError(`${tag} block unavailable`);
    }
    // a null / numberless answer is not "unsupported": the tag exists but could not be read
    if (n === null || n === undefined) throw new ChainUnavailableError(`${tag} block missing in response`);
    // a finality tag above head is an inconsistent answer: fail closed
    if (n > head) throw new ChainUnavailableError(`${tag} block ${n} is above head ${head}`);
    return n < floor
      ? { number: n, source: tag }
      : { number: floor, source: `${p.confirmations} confirmations` };
  }
  return { number: floor, source: `${p.confirmations} confirmations` };
}

/**
 * Verifies a reviewer's PolicyVault deployment before it can be registered:
 *  - the RPC is on the expected chain;
 *  - the transaction is a successful contract creation (no `to`) whose sender IS the proven Owner;
 *  - the created code is the committed PolicyVault build with owner = that Owner and the fixed token,
 *    registry and EIP-712 immutables (masked runtime keccak + every immutable, as H2 checks per signature);
 *  - the vault's on-chain owner() equals the Owner.
 * Nothing is taken from the client except the transaction hash.
 */
export async function verifyVaultDeployment(
  client: PublicClient,
  o: {
    chainId: number;
    owner: Address;
    deployTx: string;
    expectationFor: ExpectationFor;
    finality?: FinalityPolicy;
  },
): Promise<VerifiedDeployment> {
  if (!isHash(o.deployTx)) throw new RegistryError("invalid_tx_hash");
  const chainId = await client.getChainId();
  if (chainId !== o.chainId) throw new RegistryError("wrong_chain", `rpc chain ${chainId}`);
  let rcpt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try {
    rcpt = await client.getTransactionReceipt({ hash: o.deployTx });
  } catch (e) {
    // only a definite "no such receipt" is not-found; any transport failure is retryable (503)
    if ((e as { name?: string })?.name === "TransactionReceiptNotFoundError")
      throw new RegistryError("deploy_tx_not_found");
    throw new ChainUnavailableError("receipt lookup failed");
  }
  if (rcpt.status !== "success") throw new RegistryError("deploy_tx_failed");
  if (rcpt.to !== null || !rcpt.contractAddress) throw new RegistryError("not_a_contract_creation");
  if (!isAddressEqual(rcpt.from, o.owner)) throw new RegistryError("deployer_not_owner");
  const final = await finalBlock(client, o.finality);
  if (rcpt.blockNumber > final.number)
    throw new RegistryError("deploy_not_confirmed", `deployment block is not final yet (${final.source})`);
  const canonical = await client.getBlock({ blockNumber: rcpt.blockNumber });
  if (canonical.hash !== rcpt.blockHash) throw new RegistryError("deploy_not_canonical");
  const vault = getAddress(rcpt.contractAddress);
  const code = await client.getCode({ address: vault });
  const bad = verifyRuntimeCode(code ?? null, o.expectationFor({ vault, owner: getAddress(o.owner) }));
  if (bad) throw new RegistryError("vault_runtime_mismatch", bad.code);
  const onchainOwner = await client.readContract({
    address: vault,
    abi: policyVaultAbi,
    functionName: "owner",
  });
  if (!isAddressEqual(onchainOwner, o.owner)) throw new RegistryError("deployer_not_owner");
  return {
    vaultAddress: vault,
    deployTx: o.deployTx.toLowerCase() as Hex,
    deployBlock: rcpt.blockNumber,
    deployBlockHash: rcpt.blockHash,
    owner: getAddress(o.owner),
  };
}

export type ReverifyResult =
  | { kind: "ok"; deployBlock: bigint; deployBlockHash: Hex }
  | { kind: "moved"; deployBlock: bigint; deployBlockHash: Hex }
  | { kind: "invalid"; reason: string };

/**
 * T5 startup re-verification of a REGISTERED deployment against the canonical chain. Returns "invalid"
 * (the caller suspends the vault: fail closed) when the deployment transaction is missing, failed, created
 * another address, is not final, is not in the canonical block, or the runtime no longer matches; "moved"
 * when the same transaction now sits in a different final block (the caller rebuilds the vault's index).
 * Transport errors THROW: nothing is decided on an RPC that could not answer.
 */
export async function reverifyDeployment(
  client: PublicClient,
  o: {
    chainId: number;
    vault: { vaultAddress: Address; deployTx: Hex; deployBlock: bigint; deployBlockHash: Hex | null };
    owner: Address;
    expectationFor: ExpectationFor;
    finality?: FinalityPolicy;
  },
): Promise<ReverifyResult> {
  const chainId = await client.getChainId();
  if (chainId !== o.chainId) throw new Error(`rpc chain ${chainId}, expected ${o.chainId}`);
  let rcpt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try {
    rcpt = await client.getTransactionReceipt({ hash: o.vault.deployTx });
  } catch (e) {
    if ((e as { name?: string })?.name === "TransactionReceiptNotFoundError")
      return { kind: "invalid", reason: "deploy_tx_missing" };
    throw e;
  }
  if (rcpt.status !== "success" || rcpt.to !== null || !rcpt.contractAddress)
    return { kind: "invalid", reason: "deploy_tx_inconsistent" };
  if (!isAddressEqual(rcpt.contractAddress, o.vault.vaultAddress))
    return { kind: "invalid", reason: "deploy_address_mismatch" };
  if (!isAddressEqual(rcpt.from, o.owner)) return { kind: "invalid", reason: "deployer_not_owner" };
  const final = await finalBlock(client, o.finality);
  if (rcpt.blockNumber > final.number) return { kind: "invalid", reason: "deploy_not_final" };
  const canonical = await client.getBlock({ blockNumber: rcpt.blockNumber });
  if (canonical.hash !== rcpt.blockHash) return { kind: "invalid", reason: "deploy_not_canonical" };
  const code = await client.getCode({ address: o.vault.vaultAddress });
  const bad = verifyRuntimeCode(
    code ?? null,
    o.expectationFor({ vault: getAddress(o.vault.vaultAddress), owner: getAddress(o.owner) }),
  );
  if (bad) return { kind: "invalid", reason: "vault_runtime_mismatch" };
  const same =
    rcpt.blockNumber === o.vault.deployBlock &&
    (o.vault.deployBlockHash === null ||
      o.vault.deployBlockHash.toLowerCase() === rcpt.blockHash.toLowerCase());
  return { kind: same ? "ok" : "moved", deployBlock: rcpt.blockNumber, deployBlockHash: rcpt.blockHash };
}

/**
 * Verifies that the Owner already created this session in THEIR vault (from their own wallet): it exists,
 * is not revoked or expired, and may pay for `serviceId`.
 */
export async function verifySessionOnChain(
  client: PublicClient,
  o: { vault: Address; session: Address; serviceId: Hex },
): Promise<{ generation: bigint; perTxCap: bigint; sessionCap: bigint; expiry: bigint }> {
  const [s, block, allowed] = await Promise.all([
    client.readContract({
      address: o.vault,
      abi: policyVaultAbi,
      functionName: "getSession",
      args: [o.session],
    }),
    client.getBlock(),
    client.readContract({
      address: o.vault,
      abi: policyVaultAbi,
      functionName: "isServiceAllowed",
      args: [o.session, o.serviceId],
    }),
  ]);
  if (s.generation === 0n) throw new RegistryError("session_not_created");
  if (s.revoked) throw new RegistryError("session_revoked");
  if (BigInt(block.timestamp) >= BigInt(s.expiry)) throw new RegistryError("session_expired");
  if (!allowed) throw new RegistryError("service_not_allowed");
  return {
    generation: s.generation,
    perTxCap: s.perTxCap,
    sessionCap: s.sessionCap,
    expiry: BigInt(s.expiry),
  };
}

/** True once the Owner's own revokeSession transaction is on chain. */
export async function isSessionRevokedOnChain(
  client: PublicClient,
  vault: Address,
  session: Address,
): Promise<boolean> {
  const s = await client.readContract({
    address: vault,
    abi: policyVaultAbi,
    functionName: "getSession",
    args: [session],
  });
  return s.revoked;
}
