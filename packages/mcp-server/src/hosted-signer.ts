import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type BoundedSignerOptions, boundedSessionSigner } from "./keystore-signer.js";
import type { SessionSigner } from "./signer.js";

/**
 * Hosted session signer (Option B): one Agent Session Key held by the backend for a remote runtime
 * (Claude Web/Mobile). The caller decrypts the key from the hosted key store and passes it here; it stays
 * in this closure. Signing rules are exactly the keystore signer's (`boundedSessionSigner`): only tier-0
 * PolicyVault.pay within `policy`, the H2 live boundary before every Aevum signature, the recovered
 * signer checked afterwards, and never the Owner (`forbiddenAddresses`).
 */
export function hostedSessionSigner(privateKey: Hex, o: BoundedSignerOptions): SessionSigner {
  return boundedSessionSigner(privateKeyToAccount(privateKey), "hosted", o);
}
