import { policyVaultAbi, requiresLegacyTx } from "@proofmeter/shared";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  custom,
  type EIP1193Provider,
  type Hex,
  isAddressEqual,
} from "viem";

export type RevokeCheck = { ok: true } | { ok: false; reason: string };

/**
 * Pure authorization gate for the revoke action. All four conditions are required:
 * an injected wallet, the expected chain, the connected account equal to PolicyVault.owner(),
 * and explicit confirmation.
 */
export function checkRevokeAuthorization(p: {
  hasInjectedWallet: boolean;
  walletChainId: number | undefined;
  expectedChainId: number;
  connected: string | undefined;
  vaultOwner: string | undefined;
  confirmed: boolean;
}): RevokeCheck {
  if (!p.hasInjectedWallet) return { ok: false, reason: "No injected wallet found." };
  if (p.walletChainId !== p.expectedChainId)
    return {
      ok: false,
      reason: `Wallet is on chain ${p.walletChainId ?? "?"}; switch to chain ${p.expectedChainId}.`,
    };
  if (!p.connected) return { ok: false, reason: "No wallet account connected." };
  if (!p.vaultOwner || !isAddressEqual(p.connected as Address, p.vaultOwner as Address))
    return { ok: false, reason: "Connected account is not PolicyVault.owner(); only the Owner can revoke." };
  if (!p.confirmed) return { ok: false, reason: NOT_CONFIRMED };
  return { ok: true };
}

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

/**
 * Revokes a session with the user's injected wallet. The private key never leaves the wallet:
 * nothing is stored in browser storage. Owner is re-read from the chain through the wallet.
 */
export async function revokeWithInjectedWallet(p: {
  vault: Address;
  session: Address;
  sessionLabel: string;
  expectedChainId: number;
  confirm: (message: string) => boolean;
}): Promise<{ txHash: Hex }> {
  const eth = typeof window === "undefined" ? undefined : window.ethereum;
  const pre = checkRevokeAuthorization({
    hasInjectedWallet: !!eth,
    walletChainId: p.expectedChainId,
    expectedChainId: p.expectedChainId,
    connected: "0x0000000000000000000000000000000000000000",
    vaultOwner: "0x0000000000000000000000000000000000000000",
    confirmed: true,
  });
  if (!pre.ok || !eth) throw new Error(pre.ok ? "No injected wallet found." : pre.reason);
  const wallet = createWalletClient({ transport: custom(eth) });
  const reader = createPublicClient({ transport: custom(eth) });
  const [account] = await wallet.requestAddresses();
  const chainId = await wallet.getChainId();
  const owner =
    chainId === p.expectedChainId
      ? await reader.readContract({ address: p.vault, abi: policyVaultAbi, functionName: "owner" })
      : undefined;
  const base = {
    hasInjectedWallet: true,
    walletChainId: chainId,
    expectedChainId: p.expectedChainId,
    connected: account,
    vaultOwner: owner,
  };
  const gate = checkRevokeAuthorization({ ...base, confirmed: true });
  if (!gate.ok) throw new Error(gate.reason);
  const confirmed = p.confirm(
    `Revoke the ${p.sessionLabel} session ${p.session}?\n\nThis sends PolicyVault.revokeSession on chain ${chainId} from ${account}. The session can no longer pay. This cannot be undone (a new session must be created).`,
  );
  const final = checkRevokeAuthorization({ ...base, confirmed });
  if (!final.ok) throw new Error(final.reason);
  // The wallet may have switched account or chain while the confirmation dialog was open: read both again
  // from the wallet (no prompt) immediately before sending, and refuse on any change.
  const [nowAccount] = await wallet.getAddresses();
  const nowChainId = await wallet.getChainId();
  if (!nowAccount || !isAddressEqual(nowAccount, account as Address) || nowChainId !== chainId)
    throw new Error("The wallet account or network changed during confirmation; nothing was sent.");
  const txHash = await wallet.writeContract({
    account: account as Address,
    chain: null,
    address: p.vault,
    abi: policyVaultAbi,
    functionName: "revokeSession",
    args: [p.session],
    ...(requiresLegacyTx(chainId) ? { type: "legacy" as const } : {}),
  });
  return { txHash };
}

/** The confirmation dialog's "Cancel" ends here (see checkRevokeAuthorization). */
export const NOT_CONFIRMED = "Revocation was not confirmed.";

/** True when the Owner declined: the confirmation dialog or the wallet's EIP-1193 rejection (code 4001). */
export function isUserRejection(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 8; x = (x as { cause?: unknown }).cause, i++) {
    const o = x as { code?: unknown; name?: unknown; message?: unknown };
    if (o.code === 4001 || o.name === "UserRejectedRequestError" || o.message === NOT_CONFIRMED) return true;
  }
  return false;
}

export type RevokeReceipt =
  | { status: "success" | "reverted"; txHash: Hex }
  /** Cancelled or replaced in the wallet by a different same-nonce transaction: not a revoke. */
  | { status: "replaced"; txHash: Hex };

/**
 * Waits for the revoke transaction's receipt through the Owner's wallet. Resolves only on a definite on-chain
 * outcome; a timeout or RPC error throws, and the caller must treat that as "outcome unknown", never as failed.
 * viem follows same-nonce replacements: a speed-up ("repriced") is still this revoke, reported with the new
 * hash; a wallet "Cancel" or any other replacement is reported as replaced, never as a revocation.
 */
export async function waitForRevokeReceipt(txHash: Hex): Promise<RevokeReceipt> {
  const eth = typeof window === "undefined" ? undefined : window.ethereum;
  if (!eth) throw new Error("No injected wallet to read the receipt from.");
  const reader = createPublicClient({ transport: custom(eth) });
  let replacedBy: "repriced" | "other" | undefined;
  const r = await reader.waitForTransactionReceipt({
    hash: txHash,
    timeout: 120_000,
    onReplaced: (x) => {
      replacedBy = x.reason === "repriced" ? "repriced" : "other";
    },
  });
  if (r.transactionHash.toLowerCase() === txHash.toLowerCase()) return { status: r.status, txHash };
  if (replacedBy === "repriced") return { status: r.status, txHash: r.transactionHash };
  return { status: "replaced", txHash: r.transactionHash };
}
