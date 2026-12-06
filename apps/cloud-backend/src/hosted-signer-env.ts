/**
 * Option B hosted signer configuration. OFF unless HOSTED_SIGNER_KEK is set; then every value is parsed
 * strictly and anything malformed stops startup (fail closed) instead of being ignored.
 *
 *  HOSTED_SIGNER_KEK           base64 of 32 random bytes (secret; key-encryption key of the hosted key store)
 *  HOSTED_SIGNER_KEK_ID        KEK generation label stored with each sealed key (default "k1")
 *  HOSTED_SIGNER_LIVE_CHAIN    "44005" to allow hosted signing on Aevum; unset = every Aevum signature refused
 *  HOSTED_MAX_PAYMENT_RAW      signer ceiling per payment, raw units (default 10000, as the plugin)
 *  HOSTED_MAX_FEE_WEI          native-fee ceiling per payment (default 2e15, as the plugin)
 *  HOSTED_MAX_SIGNATURES       persistent signature fuse per hosted session, lifetime (default 50)
 */
import { AEVUM_CHAIN_ID } from "@proofmeter/shared";
import type { HostedSignerPolicy } from "./remote-mcp/payments.js";

export interface HostedSignerEnv {
  HOSTED_SIGNER_KEK?: string;
  HOSTED_SIGNER_KEK_ID?: string;
  HOSTED_SIGNER_LIVE_CHAIN?: string;
  HOSTED_MAX_PAYMENT_RAW?: string;
  HOSTED_MAX_FEE_WEI?: string;
  HOSTED_MAX_SIGNATURES?: string;
}

const UINT = /^[1-9][0-9]{0,29}$/;
function uint(name: string, v: string | undefined, dflt: bigint): bigint {
  if (v === undefined) return dflt;
  if (!UINT.test(v)) throw new Error(`${name} must be a positive integer`);
  return BigInt(v);
}

export function parseHostedSignerEnv(
  e: HostedSignerEnv,
): { kek: string; kekId: string; policy: HostedSignerPolicy } | undefined {
  const others = [
    e.HOSTED_SIGNER_KEK_ID,
    e.HOSTED_SIGNER_LIVE_CHAIN,
    e.HOSTED_MAX_PAYMENT_RAW,
    e.HOSTED_MAX_FEE_WEI,
    e.HOSTED_MAX_SIGNATURES,
  ];
  if (e.HOSTED_SIGNER_KEK === undefined || e.HOSTED_SIGNER_KEK === "") {
    if (others.some((x) => x !== undefined)) throw new Error("HOSTED_* settings require HOSTED_SIGNER_KEK");
    return undefined;
  }
  const live = e.HOSTED_SIGNER_LIVE_CHAIN;
  if (live !== undefined && live !== String(AEVUM_CHAIN_ID))
    throw new Error(`HOSTED_SIGNER_LIVE_CHAIN must be unset or ${AEVUM_CHAIN_ID}`);
  const maxSignatures = uint("HOSTED_MAX_SIGNATURES", e.HOSTED_MAX_SIGNATURES, 50n);
  if (maxSignatures > 10_000n) throw new Error("HOSTED_MAX_SIGNATURES must be at most 10000");
  return {
    kek: e.HOSTED_SIGNER_KEK,
    kekId: e.HOSTED_SIGNER_KEK_ID ?? "k1",
    policy: {
      maxAmountRaw: uint("HOSTED_MAX_PAYMENT_RAW", e.HOSTED_MAX_PAYMENT_RAW, 10_000n),
      maxFeeWei: uint("HOSTED_MAX_FEE_WEI", e.HOSTED_MAX_FEE_WEI, 2_000_000_000_000_000n),
      maxSignatures: Number(maxSignatures),
      ...(live ? { liveSigningEnabledFor: AEVUM_CHAIN_ID } : {}),
    },
  };
}
