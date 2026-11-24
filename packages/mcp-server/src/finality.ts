import type { Hex, PublicClient } from "viem";

/**
 * Finality policy used before any evidence is allowed to RELEASE a payment hold (a proven revert, or a
 * nonce consumed by another transaction). Success paths are unaffected.
 *
 *   tag    the RPC's `finalized` (or `safe`) block tag. Default. If the RPC does not support the tag or
 *          the call fails, finality is unknown and the payment stays unresolved (fail closed).
 *   depth  N confirmations below `latest`. Only for chains whose finality is known to be depth-based; it
 *          is never chosen automatically.
 *
 * Aevum (44005): whether `finalized`/`safe` are served has NOT been verified (no live RPC calls in this
 * change). With the default policy an unsupported tag keeps reverted / nonce-replaced payments held for
 * operator review; it never releases them.
 */
export type FinalityPolicy =
  | { kind: "tag"; tag: "finalized" | "safe" }
  | { kind: "depth"; confirmations: number };

export const DEFAULT_FINALITY: FinalityPolicy = { kind: "tag", tag: "finalized" };

/** Highest block number considered final, or null when it cannot be established. */
export async function finalHead(client: PublicClient, p: FinalityPolicy): Promise<bigint | null> {
  try {
    if (p.kind === "tag") {
      const b = await client.getBlock({ blockTag: p.tag });
      return b.number ?? null;
    }
    if (!Number.isInteger(p.confirmations) || p.confirmations < 1) return null;
    const latest = await client.getBlockNumber({ cacheTime: 0 });
    const h = latest - BigInt(p.confirmations) + 1n;
    return h >= 0n ? h : null;
  } catch {
    return null;
  }
}

/**
 * True only if block `number` is at or below the final head AND the canonical block at that height
 * still has `hash` (i.e. the evidence was not reorganised away). Any failure returns false.
 */
export async function isFinalCanonical(
  client: PublicClient,
  p: FinalityPolicy,
  number: bigint,
  hash: Hex,
): Promise<boolean> {
  const head = await finalHead(client, p);
  if (head === null || number > head) return false;
  try {
    const b = await client.getBlock({ blockNumber: number });
    return (b.hash ?? "").toLowerCase() === hash.toLowerCase();
  } catch {
    return false;
  }
}
