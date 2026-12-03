import { policyVaultAbi, requiresLegacyTx } from "@proofmeter/shared";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  custom,
  type EIP1193Provider,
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
  if (!p.confirmed) return { ok: false, reason: "Revocation was not confirmed." };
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
}): Promise<{ txHash: string }> {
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
